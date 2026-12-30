---
title: JDK 常见线程池
sidebarTitle: JDK 线程池
---

# JDK 常见线程池

很多人在初学并发时，对线程池的印象停留在 `Executors` 提供的那几个快捷工厂方法。但在真实的线上事故与源码排查中，决定系统生死的从来不是“记住了几个工厂名”，而是 `ThreadPoolExecutor` 的七个核心参数、位运算状态机 `ctl`、任务提交流程、工作线程 `Worker` 的不可重入锁，以及过载时的反压与异常兜底机制。

## `Executors` 快捷工厂的底层真相与隐藏风险

`java.util.concurrent.Executors` 提供了五个最常见的静态工厂方法，前四个底层都封装了 `ThreadPoolExecutor`，最后一个基于 `ForkJoinPool`：

| 工厂方法 | 底层核心配置 | 隐藏的线上风险 |
| --- | --- | --- |
| `newFixedThreadPool(n)` | `core = max = n`，`LinkedBlockingQueue`（默认无界） | 线程数虽固定，但生产快于消费时队列无限堆积导致 OOM |
| `newSingleThreadExecutor()` | `core = max = 1`，`LinkedBlockingQueue`（默认无界） | 单线程阻塞会拖死后续所有任务，同样存在队列堆积 OOM 风险 |
| `newCachedThreadPool()` | `core = 0`，`max = Integer.MAX_VALUE`，`SynchronousQueue`，60s 回收 | 高并发突发或下游变慢时疯狂创建线程，引发上下文切换风暴甚至 OOM |
| `newScheduledThreadPool(n)` | `ScheduledThreadPoolExecutor`，`DelayedWorkQueue`（延迟无界堆） | 周期任务抛出未捕获异常会静默中止后续调度，且单机调度无分布式互斥 |
| `newWorkStealingPool()` | JDK 8+ `ForkJoinPool` 工作窃取模型，默认并行度为 CPU 核数 | 不保证任务执行顺序，不适合强依赖先后次序的业务 |

几个值得留意的底层实现细节：`newSingleThreadExecutor()` 外层包裹了一层 `FinalizableDelegatedExecutorService`，刻意阻止调用方将其强转回 `ThreadPoolExecutor` 去篡改核心线程数，确保串行语义不被破坏；并且如果唯一的那个工作线程因未捕获异常退出，线程池会自动补建一个新线程接管剩余任务。`newCachedThreadPool()` 使用的 `SynchronousQueue` 容量为 0，本身不缓存任何任务，每次 `offer` 必须有空闲线程正在 `poll` 接手，否则立刻触发创建新线程。

至于 `newScheduledThreadPool`，它底层的 `DelayedWorkQueue` 是一个按触发时间戳排序的最小堆数组（自动扩容，因此 `maximumPoolSize` 参数实际上不生效）。使用它的两个周期调度方法时务必区分清楚：

- **`scheduleAtFixedRate`**：以上一次任务的**开始时间**为基准按固定频率触发；若某次任务耗时超过周期，下一次会紧接着立刻执行，容易在慢任务场景下形成持续积压。
- **`scheduleWithFixedDelay`**：以上一次任务的**结束时间**为基准，再等待固定间隔后触发下一次，能有效避免任务重叠，大多数轮询同步任务应优先选它。

同时要格外注意：`ScheduledThreadPoolExecutor` 中周期任务一旦抛出未捕获异常，该任务会被标记为失败并**彻底停止后续调度，且不会主动打印任何堆栈**，因此周期任务内部必须用 `try-catch` 兜底日志。

正因为 `Executors` 把最危险的两个参数——**队列边界**和**最大线程数**——悄悄藏在了默认实现里，生产代码应当一律通过 `new ThreadPoolExecutor(...)` 显式构造，把每一个边界都白纸黑字写清楚。

## `ThreadPoolExecutor` 核心参数与位运算状态机

`ThreadPoolExecutor` 的完整构造函数接收七个参数，共同决定线程池的容量、生命周期与过载行为：

| 参数 | 类型 | 职责与底层作用 |
| --- | --- | --- |
| `corePoolSize` | `int` | 核心线程数，默认常驻不回收（除非开启 `allowCoreThreadTimeOut`） |
| `maximumPoolSize` | `int` | 允许存在的最大线程总数（核心 + 非核心） |
| `keepAliveTime` / `unit` | `long` / `TimeUnit` | 多余空闲线程等待新任务的超时时间，超时后退出回收 |
| `workQueue` | `BlockingQueue<Runnable>` | 存放待执行任务的阻塞队列，直接决定缓冲与反压能力 |
| `threadFactory` | `ThreadFactory` | 创建新线程的工厂，用于统一线程命名、守护状态与未捕获异常处理器 |
| `handler` | `RejectedExecutionHandler` | 线程与队列双双打满时的拒绝策略 |

在内部实现上，`ThreadPoolExecutor` 用一个 `AtomicInteger ctl` 变量同时编码了两个关键状态：

- **高 3 位（`runState`）**：表示线程池当前的生命周期状态。
- **低 29 位（`workerCount`）**：表示当前有效的工作线程数量（上限约 5.36 亿）。

之所以把两个信息压缩进同一个 32 位原子整数，是为了**通过单次 CAS 操作同时保证“状态校验”和“线程数增减”的原子性**，避免用两个独立字段时出现“刚判断完正在运行、线程数加一前池子却被关闭”的竞态中间态。

线程池共有五种状态，按数值严格单调递增，流转不可逆：

<NoteFlow :steps="[
  {
    title: 'RUNNING (-1 << 29)',
    tag: '正常运行',
    desc: '接收新提交的任务，并持续从阻塞队列取出任务执行。'
  },
  {
    title: 'SHUTDOWN (0 << 29) / STOP (1 << 29)',
    tag: '关闭入口',
    desc: '调用 shutdown() 进入 SHUTDOWN（拒收新任务，但把队列里的跑完）；调用 shutdownNow() 进入 STOP（拒收新任务，清空并返回队列剩余任务，同时中断正在运行的线程）。'
  },
  {
    title: 'TIDYING (2 << 29)',
    tag: '整理过渡',
    desc: '所有任务彻底终止且 workerCount 归零，即将回调钩子方法 terminated()。'
  },
  {
    title: 'TERMINATED (3 << 29)',
    tag: '彻底终结',
    desc: 'terminated() 执行完毕，线程池生命周期彻底结束。'
  }
]" />

## `execute()` 提交流程与“核心 → 队列 → 最大”的设计哲学

所有任务提交最终都会落到 `execute(Runnable command)` 方法。简化后的核心源码清晰地展示了四步决策：

```java
public void execute(Runnable command) {
    if (command == null) throw new NullPointerException();
    int c = ctl.get();
    // 1. 当前工作线程数 < corePoolSize：直接尝试创建核心线程执行
    if (workerCountOf(c) < corePoolSize) {
        if (addWorker(command, true)) return;
        c = ctl.get();
    }
    // 2. 线程池仍处于 RUNNING 且成功入队
    if (isRunning(c) && workQueue.offer(command)) {
        int recheck = ctl.get();
        // 二次检查：入队瞬间线程池可能已被 shutdown，需回滚移除并触发拒绝
        if (!isRunning(recheck) && remove(command)) {
            reject(command);
        } else if (workerCountOf(recheck) == 0) {
            // 兜底机制：防止 corePoolSize 为 0 或核心线程刚好全部回收导致队列任务无人消费
            addWorker(null, false);
        }
    }
    // 3. 队列已满（或非 RUNNING）：尝试创建非核心线程兜底，失败则拒绝
    else if (!addWorker(command, false)) {
        reject(command);
    }
}
```

这里有三个经常在源码排查中被追问的关键点：

第一，**为什么顺序是“核心线程 → 阻塞队列 → 最大线程”，而不是先扩到最大线程再入队？** 这是典型的“优先复用、克制建线程”的工程权衡。创建和销毁操作系统线程需要分配线程栈内存并触发内核调度，成本远高于往内存队列放一个对象引用。对于短时流量毛刺，用队列削峰填谷就能平稳消化；只有当队列也彻底塞满，才证明系统面临持续过载，此时再扩容到 `maximumPoolSize` 拼全力消化。这也直接解释了一个经典陷阱：**只要使用了无界队列（如默认容量的 `LinkedBlockingQueue`），`workQueue.offer()` 永远返回 `true`，`maximumPoolSize` 就形同虚设，永远不会触发扩容。**

第二，**入队成功后为什么要做 `recheck`？** 因为在多线程并发下，`isRunning(c)` 判断通过到 `workQueue.offer(command)` 完成之间存在时间窗口，另一线程可能恰好调用了 `shutdown()`。如果不做二次检查并移除任务，这个任务就会孤零零地留在队列里永远没人执行。

第三，**`workerCountOf(recheck) == 0` 的兜底有什么用？** 当 `corePoolSize` 设为 0（或开启了核心线程超时回收导致工作线程刚好归零）时，任务虽然进了队列，但池里一个活着的线程都没有，此时必须调用 `addWorker(null, false)` 补建一个不带初始任务的非核心线程去把队列里的任务领走。

## `Worker` 为什么继承 AQS 且做成不可重入锁

线程池里的每个工作线程都被包装成一个内部类 `Worker`，它的类声明非常有意思：`private final class Worker extends AbstractQueuedSynchronizer implements Runnable`。它自己实现了一把极简的**不可重入独占锁**。

引入这把锁的核心目的是**区分线程当前处于“空闲等任务”还是“正在跑业务”**：在 `runWorker()` 执行具体任务前，Worker 会调用 `w.lock()` 上锁，任务跑完在 `finally` 里 `w.unlock()`。当外部调用 `shutdown()` 触发 `interruptIdleWorkers()` 优雅停机时，它会遍历所有 Worker 并尝试 `w.tryLock()`——**能抢到锁的说明线程正闲着卡在队列取任务，可以安全中断；抢不到锁的说明正在执行业务代码，绝不粗暴打断**。

至于为什么要刻意做成**不可重入**（而不是直接用 `ReentrantLock`），是为了防止任务执行过程中，业务代码反过来调用 `setCorePoolSize()` 等会触发 `interruptIdleWorkers()` 的方法时，当前线程凭借可重入特性重新拿到自己的锁，从而把自己正在执行的任务误中断。此外，`Worker` 在构造函数里会把 AQS 的 `state` 初始化为 `-1`，在 `runWorker` 真正开始前屏蔽一切中断请求，直到 `runWorker` 第一行调用 `w.unlock()` 将 `state` 归零后才允许中断。

## `getTask()` 与空闲线程回收机制

Worker 线程启动后，会在 `runWorker` 里通过 `while (task != null || (task = getTask()) != null)` 不断拉取任务。只要 `getTask()` 返回 `null`，循环结束，线程的 `run()` 方法自然退出，线程也就随之销毁。空闲线程回收的秘密全在 `getTask()` 里：

```java
private Runnable getTask() {
    boolean timedOut = false;
    for (;;) {
        int c = ctl.get();
        int wc = workerCountOf(c);
        // 是否对该线程启用超时等待回收
        boolean timed = allowCoreThreadTimeOut || wc > corePoolSize;

        if ((wc > maximumPoolSize || (timed && timedOut))
            && (wc > 1 || workQueue.isEmpty())) {
            if (compareAndDecrementWorkerCount(c))
                return null;
            continue;
        }
        try {
            Runnable r = timed
                ? workQueue.poll(keepAliveTime, TimeUnit.NANOSECONDS)
                : workQueue.take();
            if (r != null) return r;
            timedOut = true;
        } catch (InterruptedException retry) {
            timedOut = false;
        }
    }
}
```

这段逻辑揭示了一个反直觉的事实：**线程池内部根本没有给线程贴“核心线程”或“非核心线程”的标签**。它只看当前总线程数 `wc` 是否大于 `corePoolSize`（或者是否开启了 `allowCoreThreadTimeOut(true)`）。只要 `wc > corePoolSize`，每个来取任务的线程都会走带超时的 `workQueue.poll(keepAliveTime, ...)`；谁先在 `keepAliveTime` 内拿不到任务超时了，谁就 CAS 扣减 `workerCount` 并返回 `null` 退出，直到 `wc` 回落到 `corePoolSize` 为止，剩下的线程就会切回永久阻塞的 `workQueue.take()` 常驻等待。

如果业务对冷启动延迟敏感（比如大促刚开闸的第一批请求不想承受现建线程的开销），可以提前调用 `prestartCoreThread()` 或 `prestartAllCoreThreads()` 在应用启动阶段就把核心线程预热到位。

## 阻塞队列选型与拒绝策略兜底

`workQueue` 和 `handler` 是决定线程池在洪峰下是否崩溃的最后两道防线。常用阻塞队列的取舍如下：

| 阻塞队列 | 底层结构与边界 | 工程适用场景 |
| --- | --- | --- |
| `ArrayBlockingQueue` | 有界定长数组，构造时必须指定容量 | **生产首选**，内存占用确定，能配合拒绝策略形成清晰反压 |
| `LinkedBlockingQueue` | 单向链表，默认容量 `Integer.MAX_VALUE` | 必须显式传入有界容量时才考虑，否则存在 OOM 风险 |
| `SynchronousQueue` | 零容量直接交接，不存储元素 | 适合短任务、高吞吐且显式限制了 `max` 的 cached 风格池 |
| `PriorityBlockingQueue` | 无界最小堆，按优先级出队 | 需要区分任务紧急程度的调度场景（需自行控流防 OOM） |
| `DelayedWorkQueue` | 自动扩容最小堆，按到期时间出队 | `ScheduledThreadPoolExecutor` 专用 |

当队列满且线程数已达 `maximumPoolSize` 时，就会触发 `RejectedExecutionHandler`：

| 内置拒绝策略 | 触发行为 | 典型风险与适用点 |
| --- | --- | --- |
| `AbortPolicy`（默认） | 直接抛出 `RejectedExecutionException` | 调用方必须显式捕获处理，适合需要快速失败并向上游报错的接口 |
| `CallerRunsPolicy` | 退回给提交任务的调用者线程亲自执行 | 天然形成背压让上游慢下来；但若提交者是 Tomcat 请求线程，会拖慢接口响应 |
| `DiscardPolicy` | 静默丢弃当前新任务，不抛异常 | 极易造成无感知丢数据，仅限无关痛痒的埋点或日志 |
| `DiscardOldestPolicy` | 丢弃队头最老的任务，重新尝试提交当前任务 | 可能丢掉关键历史请求，且不能与 `PriorityBlockingQueue` 混用 |

对于订单落库、支付通知这类绝不能静默丢失的核心任务，千万不要把可靠性赌在内存线程池上，应当自定义 `RejectedExecutionHandler` 做落库、发 MQ 重试或触发紧急告警：

```java
public class PersistRejectedHandler implements RejectedExecutionHandler {
    @Override
    public void rejectedExecution(Runnable r, ThreadPoolExecutor executor) {
        log.warn("task rejected, fallback to db, queueSize={}", executor.getQueue().size());
        // 执行持久化落库、转发至 MQ 异步重试，并递增拒绝监控指标
    }
}
```

## `execute` 与 `submit` 的异常陷阱及优雅停机

线上排查“异步任务莫名其妙没执行，日志里却连一条报错都没有”，十有八九是踩了 `submit()` 吞异常的坑：

| 提交方式 | 返回值 | 任务内部抛出未捕获异常时的表现 |
| --- | --- | --- |
| `execute(Runnable)` | `void` | 异常直接抛给线程的 `UncaughtExceptionHandler`，当前 Worker 线程销毁并由线程池补建新线程 |
| `submit(Runnable/Callable)` | `Future<T>` | 内部将任务包装成 `FutureTask`，异常被 `setException` 捕获暂存，**只要不调用 `future.get()` 就会被永远静默吞掉** |

因此，使用 `submit()` 时要么务必消费 `Future` 并处理 `ExecutionException`，要么在任务逻辑最外层统一 `try-catch` 打印错误日志；使用 `execute()` 时，则应在 `ThreadFactory` 中统一配置 `UncaughtExceptionHandler`：

```java
new ThreadFactoryBuilder()
        .setNameFormat("order-worker-%d")
        .setUncaughtExceptionHandler((t, e) -> log.error("thread {} crashed", t.getName(), e))
        .build();
```

应用发版或停机时，也不能任由进程强杀导致正在跑的业务中断或队列任务丢失。`shutdown()` 会拒收新任务并耐心等队列和运行中的任务全部跑完，而 `shutdownNow()` 会尝试中断所有运行中线程并返回尚未执行的队列任务列表。标准的优雅停机写法是两者配合使用：

```java
executor.shutdown();
try {
    if (!executor.awaitTermination(30, TimeUnit.SECONDS)) {
        executor.shutdownNow();
    }
} catch (InterruptedException e) {
    executor.shutdownNow();
    Thread.currentThread().interrupt();
}
```

需要注意的是，`shutdownNow()` 本质上只是向工作线程发送中断信号（`Thread.interrupt()`）。如果任务代码里是死循环或者吞掉了 `InterruptedException` 而不检查 `Thread.currentThread().isInterrupted()`，线程依然不会停下来。

## Spring 封装、`@Async` 陷阱与动态调参监控

在 Spring 项目中，通常使用 `ThreadPoolTaskExecutor`（Spring 对 `ThreadPoolExecutor` 的包装类，直接集成了生命周期销毁钩子）：

```java
@Bean("orderExecutor")
public ThreadPoolTaskExecutor orderExecutor() {
    ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
    executor.setCorePoolSize(8);
    executor.setMaxPoolSize(16);
    executor.setQueueCapacity(1000);
    executor.setKeepAliveSeconds(60);
    executor.setThreadNamePrefix("order-worker-");
    executor.setRejectedExecutionHandler(new ThreadPoolExecutor.CallerRunsPolicy());
    executor.setWaitForTasksToCompleteOnShutdown(true);  // 容器关闭时等待任务完成
    executor.setAwaitTerminationSeconds(30);
    executor.initialize();
    return executor;
}
```

使用 `@Async` 注解时，有三个高频雷区必须避开：首先，**务必显式指定线程池名称**（如 `@Async("orderExecutor")`），否则 Spring 默认会使用 `SimpleAsyncTaskExecutor`——它根本不是池化实现，而是**每次调用都 `new Thread()`**，高并发下瞬间把机器线程打爆；其次，`@Async` 同样依赖动态代理，同类内部 `this.xxx()` 自调用会导致异步彻底失效（原理同 [Spring AOP](/notes/java-backend/spring-aop) 的自调用问题）；最后，需要获取返回值时应声明为 `CompletableFuture<T>`，而 `void` 返回值的异步方法抛异常默认不会被调用方感知，需要实现 `AsyncConfigurer` 配置 `AsyncUncaughtExceptionHandler`。

在实际工程落地中，如何评估线程数、怎么配置监控与动态调参，往往比背 API 更重要。经典的经验估算公式只能作为**压测前的初始值**：CPU 密集型任务通常设为 `CPU 核心数 + 1`（多出来的 1 个线程用于弥补偶发页缺失导致的暂停），IO 密集型任务可参考 `CPU 核心数 × (1 + 平均等待时间 / 平均计算时间)`。但千万不要迷信公式，必须结合下游硬瓶颈综合判断——如果数据库连接池一共只有 20 个连接，业务线程池开到 200 只会让 180 个线程在等连接时白白浪费内存和调度开销。

更好的工程实践是**按业务域做好线程池隔离**（比如订单通知、报表导出、风控校验各自独立建池，并赋予 `order-worker-` 这类辨识度极高的线程前缀，避免慢业务把核心池拖垮，也方便 `jstack` 一眼定位），同时把核心监控指标接入 Prometheus / Grafana：包括 `getActiveCount()`（活跃线程数）、`getPoolSize()`（当前线程数）、`getLargestPoolSize()`（历史峰值线程数，用于反推 `max` 是否合理）、`getQueue().size()`（队列堆积深度）、`getCompletedTaskCount()` 以及自定义的拒绝次数与任务耗时分布。当发现队列长期逼近满载时，说明提交速度持续大于消费速度，应当去扩容、限流或优化下游，而不是盲目调大队列把压力憋成内存泄漏。

此外，`ThreadPoolExecutor` 原生暴露了 `setCorePoolSize`、`setMaximumPoolSize`、`setKeepAliveTime` 等运行时修改方法，这正是美团动态线程池、Hippo4j 等组件的核心原理：将参数托管在 Nacos / Apollo 配置中心，监听变更后热更新线程池配置，无需发版即可应对突发流量。唯一需要注意的是，JDK 原生的 `ArrayBlockingQueue` 底层数组长度不可变，若要动态调整队列容量，动态线程池框架通常会提供一个可动态修改 `capacity` 阈值的自定义链表阻塞队列。

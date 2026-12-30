---
title: Java 并发深度
sidebarTitle: 并发深度
---

# Java 并发深度

Java 并发的底层由两根大柱子撑起来：一根是解决“多线程为什么会看到脏数据与乱序”的 **JMM（Java 内存模型）**，另一根是解决“怎么安全且高效地协调线程”的 **JUC 工具体系**。锁升级与 AQS 同步队列在 [synchronized](/notes/java-backend/synchronized) 和 [Java Lock](/notes/java-backend/java-lock) 中单独展开，这一篇把另一半硬核地基补齐：JMM 与 happens-before、内存屏障与 `volatile`、CAS 与 `LongAdder`、`ConcurrentHashMap` 源码主干以及 `CompletableFuture` 异步编排。

## JMM：Java 内存模型与 happens-before

现代多核 CPU 为了填平处理器与主内存之间百倍的速度鸿沟，在每个核心上都内置了寄存器和 L1/L2 私有缓存，多核共享 L3 与主内存。线程执行时并不会每次读写都直达主内存，而是先在私有缓存里操作，再由缓存一致性协议（如 MESI）和写缓冲区（Store Buffer）择机刷回。这就导致线程 A 改了共享变量，线程 B 读到的可能还是自己缓存里的旧值；同时编译器（JIT）和 CPU 还会为了榨干流水线而做指令重排序。

**JMM（Java Memory Model）**并不是 JVM 的真实物理内存分区，而是一套跨硬件架构的**内存可见性与有序性规范**。它把物理缓存抽象为每个线程私有的“工作内存”和全局共享的“主内存”，并规定线程对共享变量的所有操作都必须经过工作内存（`read/load` 加载、`use/assign` 计算、`store/write` 回刷）。

开发者不需要去背不同 CPU 架构的缓存细节，只需要掌握 JMM 给出的最高层契约——**happens-before 原则**。如果操作 A happens-before 操作 B，JMM 保证 **A 所做的内存写入结果对 B 一定可见**（并不要求物理时间上绝对先执行，只要语义等价可见即可）：

| happens-before 规则 | 核心含义 |
| --- | --- |
| **程序顺序规则** | 单线程内，按代码控制流顺序，前面的操作 happens-before 后面的操作 |
| **监视器锁规则** | 对同一把锁的 `unlock` 操作 happens-before 后续对它的 `lock` 操作 |
| **volatile 变量规则** | 对一个 `volatile` 变量的写操作 happens-before 后续任意线程对它的读操作 |
| **线程启动规则** | 主线程调用 `Thread.start()` happens-before 该子线程内的所有操作 |
| **线程终止规则** | 子线程内的所有操作 happens-before 其他线程从 `Thread.join()` 成功返回 |
| **线程中断规则** | 调用 `Thread.interrupt()` happens-before 被中断线程检测到中断状态 |
| **对象终结规则** | 对象的构造函数执行结束 happens-before 它的 `finalize()` 方法开始 |
| **传递性规则** | 若 A happens-before B 且 B happens-before C，则 A happens-before C |

理解了这八条规则，很多并发追问就迎刃而解了——比如“为什么 `synchronized` 也能保证可见性？”，靠的正是监视器锁规则：释放锁前会把工作内存的修改刷新，下个线程拿锁后必然看到最新值。

在 JVM 底层，JMM 是通过在生成的机器码里插入**内存屏障（Memory Barrier）**来落地这些规则的：
- **LoadLoad 屏障**：确保前面的读操作先于后面的读操作完成；
- **StoreStore 屏障**：确保前面的写操作先于后面的写操作刷回主内存并对其他核可见；
- **LoadStore 屏障**：确保前面的读先于后面的写；
- **StoreLoad 屏障**：全能屏障（x86 架构下通常由 `lock addl $0, 0(%rsp)` 实现），强制刷新写缓冲区并使其他核心对应缓存行失效，开销最大。

## `volatile` 深度：可见性、有序性与非原子性

`volatile` 是 Java 提供的最轻量级同步关键字，底层靠内存屏障严格兑现两项承诺：**写操作前插 StoreStore、写操作后插 StoreLoad；读操作后插 LoadLoad 和 LoadStore**。

因此 `volatile` 保证**可见性**（写后立即可见、读时穿透缓存取新值）和**有序性**（禁止跨越屏障的特定重排序），但**绝不保证复合操作的原子性**。最经典的反例就是 `volatile int count; count++`——它在字节码里分成“读取 -> 加 1 -> 写回”三步，两个线程同时读到 `0`、各自算出 `1` 再写回，最终还是丢了一次更新。

在生产代码里，`volatile` 主要有三个标准用武之地：
1. **跨线程状态标志位**：如 `private volatile boolean running = true;`，工作线程循环 `while (running)`，另一个线程调 `shutdown()` 把它置 `false`。如果不加 `volatile`，JIT 编译器可能把 `running` 提升到寄存器里缓存，导致工作线程永远死循环停不下来。
2. **双重检查锁定（DCL）单例**：
   ```java
   public class Singleton {
       private static volatile Singleton instance;

       public static Singleton getInstance() {
           if (instance == null) {
               synchronized (Singleton.class) {
                   if (instance == null) {
                       instance = new Singleton();
                   }
               }
           }
           return instance;
       }
   }
   ```
   这里 `volatile` 防止的不是可见性，而是**指令重排序**。`instance = new Singleton()` 在底层分三步：（1）分配堆内存；（2）执行构造函数初始化字段；（3）把 `instance` 引用指向该内存地址。没有 `volatile` 时，步骤 2 和 3 可能被重排成 `1 -> 3 -> 2`；一旦线程 A 刚执行完 3、还没执行 2，线程 B 走到外层 `if (instance == null)` 看到非空就直接拿走了一个**半初始化对象**。加上 `volatile` 后，StoreStore 屏障卡死了 2 和 3 之间的重排。
3. **安全发布不可变对象**：用 `volatile` 引用指向一个字段全为 `final` 的不可变配置对象（`private volatile Configuration config;`），热更新时直接替换整个引用，读线程无需加锁即可安全看到完整的最新配置。

只要涉及 `++`、`+=` 或“先检查再行动”这类复合操作，就别指望 `volatile`，老老实实上锁或原子类。

## CAS、原子类与 `LongAdder` 分段思想

**CAS（Compare And Swap）**是现代无锁并发的基石，直接映射到 CPU 的硬件原子指令（如 x86 的 `lock cmpxchg`）。它的语义极其简洁：比较内存位置 `V` 当前的值是否等于预期旧值 `A`，相等则原子更新为新值 `B` 并返回 `true`，否则说明已被其他线程抢改，什么也不做返回 `false`。

在 JDK 源码里，CAS 由底层类 `sun.misc.Unsafe` 的 native 方法暴露（如 `compareAndSwapInt`、`objectFieldOffset` 获取字段内存偏移量；JDK 9+ 引入了更安全的标准替代 `VarHandle`）。以 `AtomicInteger.incrementAndGet()` 为例，它就是一个典型的**乐观锁自旋循环**：不断读当前值 `prev`、算 `next = prev + 1`、调 `compareAndSet(prev, next)`，撞车了就重试直到成功。

JUC 围绕 CAS 构建了丰富的原子类家族：`AtomicInteger` / `AtomicLong` / `AtomicBoolean` 面向基础类型，`AtomicReference<V>` 面向对象引用，`AtomicIntegerArray` 面向数组元素，`LongAdder` / `DoubleAdder` / `LongAccumulator` 面向高并发累加。但 CAS 本身也有三个绕不开的经典局限：

1. **ABA 问题**：线程 1 读到 A 后被挂起，线程 2 把 A 改成 B 又改回 A，线程 1 醒来 CAS 依然成功，却浑然不知中间已经沧海桑田。解决方案是使用带版本号的 **`AtomicStampedReference<V>`**，每次修改同时递增 `stamp` 版本号，CAS 同时核对值和版本号（只关心“有没有被改过”也可用 `AtomicMarkableReference`）。
2. **高并发自旋烧 CPU**：竞争极其激烈时，大量线程反复 CAS 失败空转，CPU 利用率飙升但有效吞吐骤降。
3. **只能保证单个内存变量的原子性**：多变量联动原子修改要么上锁，要么把多个字段封装成不可变对象塞进 `AtomicReference` 一次性替换。

为了彻底攻克“高并发计数器自旋冲突”，JDK 8 引入了 **`LongAdder`**。它的设计哲学是**空间换时间、分而治之（Striped CAS）**：内部维护一个基础值 `base` 和一个惰性扩容的 `Cell[]` 数组（每个 `Cell` 用 `@Contended` 做了缓存行填充以防伪共享）。无竞争时直接 CAS 更新 `base`；一旦发生竞争，不同线程按各自的探针哈希（Thread Probe）散列到不同的 `Cell` 槽位里各自累加，把原本 N 个线程挤独木桥的竞争拆散到多个并行通道。调用 `sum()` 时只需把 `base` 和所有 `Cell` 求和。因此统计 QPS、接口调用量等高频写低频读场景，优先选 `LongAdder`；但它也有代价——`sum()` 遍历期间不加锁，返回的是弱一致近似值，如果需要强一致的实时自增序列号，还是要用 `AtomicLong`。

## `ConcurrentHashMap` 源码主干速览

前面在 [Java 常用集合](/notes/java-backend/java-collections) 里对比过 JDK 7 分段锁（`Segment`）与 JDK 8 的演进，这里直接把 JDK 8 的 `putVal` 核心执行路径拆开看清楚：

```java
final V putVal(K key, V value, boolean onlyIfAbsent) {
    int hash = spread(key.hashCode()); // 高16位异或低16位并抹去符号位（确保非负，负数留给特殊节点）
    int binCount = 0;
    for (Node<K,V>[] tab = table;;) {
        Node<K,V> f; int n, i, fh;
        if (tab == null || (n = tab.length) == 0)
            tab = initTable(); // 1. 懒初始化：靠 CAS 修改 sizeCtl=-1 保证仅一个线程建表
        else if ((f = tabAt(tab, i = (n - 1) & hash)) == null) {
            // 2. 目标桶为空：直接用 Unsafe 的 casTabAt 无锁放入头节点
            if (casTabAt(tab, i, null, new Node<>(hash, key, value, null)))
                break;
        }
        else if ((fh = f.hash) == MOVED)
            // 3. 遇到 ForwardingNode（hash==-1），说明正在扩容，当前线程直接帮忙迁移
            tab = helpTransfer(tab, f);
        else {
            // 4. 目标桶非空：synchronized 仅锁住当前这一个桶的头节点 f
            synchronized (f) {
                if (tabAt(tab, i) == f) { // 二次确认头节点没被并发替换或迁移
                    // 按链表或红黑树（TreeBin）查找覆盖或尾插
                }
            }
            if (binCount >= TREEIFY_THRESHOLD)
                treeifyBin(tab, i);
            break;
        }
    }
    addCount(1L, binCount); // 借鉴 LongAdder 的 baseCount + CounterCell[] 分段累加 size
    return null;
}
```

JDK 8 放弃 `ReentrantLock` 改用 `synchronized`，一是因为锁对象从“一段多个桶”细化到了“单个桶头节点”，冲突概率大幅下降；二是经过 JDK 6+ 锁优化的 `synchronized` 无需为每个桶额外继承 AQS 占用大量对象内存，再加上空桶全走无锁 CAS，整体吞吐和内存占用全面胜出。

## `CompletableFuture`：现代 Java 异步编排

早期 `Future.get()` 只能傻等阻塞，无法注册回调也无法串联多个异步步骤。JDK 8 的 **`CompletableFuture`** 补齐了函数式异步编排能力，最常见的工程场景就是**把多个无依赖的远程或查库调用改成并行执行，把总耗时从累加压成 `max(各子任务耗时)`**：

```java
CompletableFuture<User> userFuture = CompletableFuture
        .supplyAsync(() -> userService.getById(userId), userExecutor);
CompletableFuture<List<Order>> orderFuture = CompletableFuture
        .supplyAsync(() -> orderService.listByUserId(userId), orderExecutor);
CompletableFuture<Credit> creditFuture = CompletableFuture
        .supplyAsync(() -> creditService.getByUserId(userId), creditExecutor);

// 阻塞等待全部并行任务完成
CompletableFuture.allOf(userFuture, orderFuture, creditFuture).join();

UserVO vo = new UserVO();
vo.setUser(userFuture.join());
vo.setOrders(orderFuture.join());
vo.setCredit(creditFuture.join());
```

把常用的编排方法按输入输出语义理顺：
- **`thenApply(T -> U)`**：同步转换上一步结果，有返回值；
- **`thenAccept(T -> void)`** / **`thenRun(Runnable)`**：消费结果或仅触发后续动作，无返回值；
- **`thenCompose(T -> CompletableFuture<U>)`**：串行链接下一个异步任务并自动扁平化（避免嵌套 `CompletableFuture<CompletableFuture<U>>`）；
- **`thenCombine(other, (T, U) -> V)`**：等两个独立 Future 都完成，合并二者结果；
- **`allOf(...)`** / **`anyOf(...)`**：等全部完成（返回 `Void`，需各自 `join` 取值）或任一最先完成即返回。

生产环境用 `CompletableFuture` 必须守住四条纪律：第一，**IO 密集型任务务必显式传入自定义业务线程池**（`supplyAsync(fn, executor)`），否则默认走 `ForkJoinPool.commonPool()`，线程数只有 `CPU 核数 - 1`，一旦做网络或数据库阻塞就会迅速耗尽拖垮全进程；第二，一定要用 `exceptionally` 或 `handle` 显式兜底异常，否则异步分支的报错会悄无声息地藏在 Future 里直到调用 `join()` 才炸出来；第三，不要在同步回调 `thenApply` 里塞阻塞 IO，否则会占死上一步的执行线程，应改用 `thenComposeAsync` 切回异步线程池；第四，`join()` 抛出非受检的 `CompletionException`，比抛出受检异常的 `get()` 更适合在 Lambda 里使用。

最后把日常并发工具的选型边界收拢成一张速查表：

| 并发诉求 | 首选工具 | 关键边界 |
| --- | --- | --- |
| 跨线程布尔状态标志 | `volatile` | 仅保可见与有序，绝不用于 `++` |
| 低竞争原子计数 / 引用替换 | `AtomicLong` / `AtomicReference` | 乐观 CAS，高并发下注意自旋开销 |
| 高并发 QPS/指标统计 | `LongAdder` | 分段 CAS 极快，`sum()` 为近似值 |
| 单 JVM 临界区互斥 | `synchronized` / `ReentrantLock` | 需要超时、可中断、多条件队列时选 Lock |
| 并发读多写少映射表 | `ConcurrentHashMap` | 读无锁、桶级锁、禁止 `null` |
| 读多写少本地缓存 | `ReentrantReadWriteLock` | 读读并发、读写互斥 |
| 生产者-消费者解耦 | `ArrayBlockingQueue` / `LinkedBlockingQueue` | 有界队列防 OOM |
| 多路并行异步编排 | `CompletableFuture` | 务必传独立业务线程池并处理异常 |
| 线程私有上下文隔离 | `ThreadLocal` | 线程池复用下 `finally` 必须 `remove()` |

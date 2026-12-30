---
title: Java Lock
sidebarTitle: Lock
---

# Java Lock

在 Java 并发编程里，如果说 `synchronized` 是 JVM 原生提供的“自动挡”同步机制，那么 `java.util.concurrent.locks.Lock` 接口及其实现类就是功能更丰富的“手动挡”。相比 `synchronized`，`Lock` 支持非阻塞尝试加锁（`tryLock`）、带超时的等待、等待期间响应中断、公平与非公平策略切换，以及绑定多个精确唤醒的条件队列（`Condition`）。换取这些灵活性的代价，是开发者必须严格遵守手动释放锁的规范，而支撑起几乎整个 JUC 锁家族的幕后功臣，正是 `AbstractQueuedSynchronizer`（简称 AQS）。

## 手动加锁与释放的最小正确范式

`ReentrantLock` 是 `Lock` 接口最常用的可重入独占锁实现。使用它的铁律只有一条：**`lock()` 之后紧跟 `try`，`unlock()` 必须放在 `finally` 块中**。

```java
private final ReentrantLock lock = new ReentrantLock();

public void update() {
    lock.lock();
    try {
        doUpdate();
    } finally {
        lock.unlock();
    }
}
```

这里有三个很容易忽略的细节：`lock()` 应当写在 `try` 块外部，防止加锁本身抛出异常（或 `lockInterruptibly()` 被中断）时误入 `finally` 调用 `unlock()` 抛出 `IllegalMonitorStateException`；`lock()` 与 `try` 之间不要夹杂任何可能抛异常的业务逻辑；无论是正常返回、提前 `return` 还是抛出运行时异常，`finally` 都能保证锁被释放。与 `synchronized` 由 JVM 在 `monitorexit` 字节码和异常表里自动兜底不同，一旦漏掉 `unlock()`，这把锁就会永远被当前线程占死，直接演变成线上死锁。

## AQS：撑起 JUC 锁体系的底层框架

`ReentrantLock`、`ReentrantReadWriteLock`、`Semaphore`、`CountDownLatch` 这些看似形态各异的同步器，内部都组合了一个继承自 `AbstractQueuedSynchronizer` 的静态内部类 `Sync`。AQS 采用了经典的模板方法模式，把线程排队、阻塞挂起、唤醒调度、超时取消等极其容易写错的并发细节全部封装在父类里，自己只维护两样核心资产：

<NoteTree :nodes="[
  {
    name: 'AbstractQueuedSynchronizer (AQS)',
    tag: '同步器基类',
    note: '封装排队、阻塞、唤醒与中断处理',
    children: [
      {
        name: 'volatile int state',
        tag: '同步状态',
        note: '由子类赋予具体语义，通过 CAS 原子更新'
      },
      {
        name: 'CLH 变体双向同步队列',
        tag: 'FIFO 等待队列',
        note: '由 head / tail 指针维护，存放抢锁失败被挂起的线程节点',
        children: [
          { name: 'Node.prev / Node.next', note: '双向链表指针，支持取消节点清理与从尾向前安全遍历' },
          { name: 'Node.thread', note: '当前封装的等待线程引用' },
          { name: 'Node.waitStatus', note: 'SIGNAL(-1) 需唤醒后继、CANCELLED(1) 已取消、CONDITION(-2) 在条件队列、PROPAGATE(-3) 共享传播' }
        ]
      }
    ]
  }
]" />

子类只需要根据自己的业务语义重写极少数受保护的方法：独占模式重写 `tryAcquire` 和 `tryRelease`，共享模式重写 `tryAcquireShared` 和 `tryReleaseShared`。`state` 在不同子类中扮演着不同角色：

| 同步工具类 | `state` 的语义 | 同步模式 |
| --- | --- | --- |
| `ReentrantLock` | 当前线程的重入次数（0 表示无锁） | 独占模式 |
| `ReentrantReadWriteLock` | 高 16 位表示读锁持有数，低 16 位表示写锁重入数 | 共享 + 独占 |
| `Semaphore` | 当前剩余可用的许可数量 | 共享模式 |
| `CountDownLatch` | 尚未归零的倒计时数量 | 共享模式 |

以 `CountDownLatch` 为例，它的 `await()` 底层就是共享获取（只要 `state != 0` 就入队挂起），而 `countDown()` 则是共享释放（每次把 `state` 减 1，减到 0 时唤醒队列中所有等待的共享节点）。

### 独占锁的获取与释放流程

在 `ReentrantLock.lock()` 调用 AQS 的模板方法 `acquire(int arg)` 时，源码逻辑非常紧凑：

```java
public final void acquire(int arg) {
    if (!tryAcquire(arg) &&
        acquireQueued(addWaiter(Node.EXCLUSIVE), arg))
        selfInterrupt();
}
```

而在解锁调用 `release(int arg)` 时，则对应着唤醒后继节点的对称过程：

```java
public final boolean release(int arg) {
    if (tryRelease(arg)) {
        Node h = head;
        if (h != null && h.waitStatus != 0)
            unparkSuccessor(h);
        return true;
    }
    return false;
}
```

把这两段代码串起来，就能看清线程从抢锁失败到被唤醒重新持锁的完整生命周期：

<NoteFlow :steps="[
  {
    title: '尝试直接抢锁 (tryAcquire)',
    tag: '快速路径',
    desc: '调用子类实现的 tryAcquire(arg)。如果直接成功则立刻返回，完全不碰队列。'
  },
  {
    title: '封装节点并入队 (addWaiter)',
    tag: 'CAS 尾插',
    desc: '抢锁失败后将当前线程包装成独占模式的 Node，通过 CAS 原子追加到同步队列尾部（首次入队会懒初始化一个哨兵 head 节点）。'
  },
  {
    title: '自旋检测与挂起 (acquireQueued)',
    tag: 'LockSupport.park',
    desc: '在死循环中检查前驱是否为 head；若是则再试一次 tryAcquire，成功则晋升为新 head。否则通过 shouldParkAfterFailedAcquire 将前驱的 waitStatus 置为 SIGNAL(-1)，再调用 LockSupport.park 挂起线程。'
  },
  {
    title: '释放与唤醒后继 (release / unparkSuccessor)',
    tag: 'LockSupport.unpark',
    desc: '持锁线程将 state 减至 0 后，检查 head 的 waitStatus 非 0，调用 unparkSuccessor 唤醒有效后继节点（若 head.next 已取消则从 tail 向前扫描定位），被唤醒的线程回到 acquireQueued 循环继续竞争。'
  }
]" />

底层的线程挂起与唤醒依托的是 `LockSupport.park()` 和 `LockSupport.unpark(Thread)`（底层调用 `Unsafe` 本地方法）。它基于“二元许可”机制工作，与 `Object.wait()` / `notify()` 相比不需要提前持有监视器锁，而且允许先 `unpark` 再 `park` 而不丢失唤醒信号，同时能精准唤醒指定线程，这正是 AQS 能够稳定调度等待队列的基础。

## 重入机制与公平 / 非公平策略

`ReentrantLock` 之所以“可重入”，是因为 `Sync` 继承自 `AbstractOwnableSynchronizer`，记录了当前独占锁的线程引用 `exclusiveOwnerThread`。当线程再次调用 `lock()` 时，如果发现 `state > 0` 且当前线程就是 `exclusiveOwnerThread`，只需直接将 `state` 累加（`state + acquires`）即可放行；相应地，每次 `unlock()` 把 `state` 减 1，直到 `state` 彻底归零才清空 `exclusiveOwnerThread` 并唤醒等待队列。

`ReentrantLock` 提供了两个构造入口：`new ReentrantLock(false)`（默认非公平锁，内部使用 `NonfairSync`）和 `new ReentrantLock(true)`（公平锁，内部使用 `FairSync`）。两者在 `tryAcquire` 中的核心差异其实就一行代码：

```java
// NonfairSync：只要 state == 0 就直接 CAS 抢锁，不管队列里有没有线程在等
if (c == 0) {
    if (compareAndSetState(0, acquires)) {
        setExclusiveOwnerThread(current);
        return true;
    }
}

// FairSync：必须先确认同步队列里没有排在前面的有效等待者，才允许 CAS 抢锁
if (c == 0) {
    if (!hasQueuedPredecessors() && compareAndSetState(0, acquires)) {
        setExclusiveOwnerThread(current);
        return true;
    }
}
```

| 策略类型 | 抢锁行为 | 性能与延迟特征 | 适用场景 |
| --- | --- | --- | --- |
| 非公平锁（默认） | 新到达的线程可直接 CAS 插队抢锁 | 吞吐量更高，但极端情况下可能造成队内线程饥饿 | 绝大多数业务场景的首选 |
| 公平锁 | 严格检查 `hasQueuedPredecessors()`，按排队顺序获取 | 延迟分布更平稳，但频繁挂起与唤醒拉低整体吞吐 | 对等待顺序有明确要求、需防饥饿的场景 |

非公平锁吞吐量更高的根本原因在于**减少线程上下文切换**。当持锁线程刚释放锁的瞬间，同步队列里被 `unpark` 的线程从内核态恢复到用户态并重新获得 CPU 时间片需要一定延迟；如果此时正好有一个处于运行态的新线程过来插队拿锁并迅速执行完临界区，就白白省掉了一次完整的上下文切换开销。因此不要误以为公平锁“更高级”，除非业务确实存在严重的线程饥饿问题，否则坚持默认的非公平锁。

## 灵活的加锁变体：`tryLock` 与 `lockInterruptibly`

当业务场景要求“拿不到锁就快速失败或降级”，而不是把请求线程一直卡死在等待队列里时，可以使用 `tryLock()`：

```java
// 1. 立即尝试：拿不到立刻返回 false，注意无参 tryLock() 即使在公平锁下也是非公平插队
if (!lock.tryLock()) {
    throw new BusinessException("操作太频繁，请稍后再试");
}
try {
    doUpdate();
} finally {
    lock.unlock();
}

// 2. 带超时尝试：最多等待 200ms，期间响应中断，且会遵循锁的公平/非公平策略
if (!lock.tryLock(200, TimeUnit.MILLISECONDS)) {
    throw new BusinessException("系统繁忙，请稍后重试");
}
try {
    doUpdate();
} finally {
    lock.unlock();
}
```

另一个经常被忽略的细节是中断响应。普通的 `lock()` 在队列里等待时不会因为其他线程调用 `interrupt()` 而退出（只是在拿到锁之后通过 `selfInterrupt()` 补回中断标志）。如果希望等待锁的线程能够响应取消信号——比如可取消的后台计算任务、或者线程池优雅停机时——就应当使用 `lockInterruptibly()`：

```java
lock.lockInterruptibly();
try {
    doUpdate();
} finally {
    lock.unlock();
}
```

一旦等待期间线程被中断，`lockInterruptibly()` 会立即抛出 `InterruptedException` 退出等待，避免线程死卡在锁上导致停机超时。

## 多条件等待队列：`Condition`

`synchronized` 配合 `wait()` / `notify()` 时，一把监视器锁只能对应一个 `WaitSet` 等待集合，很难做到精准唤醒（比如生产者和消费者混在同一个集合里，经常被迫用 `notifyAll()` 引发惊群）。而 `ReentrantLock.newCondition()` 返回的 `ConditionObject` 是 AQS 的内部类，**一把锁可以创建多个彼此独立的条件队列**。

```java
private final ReentrantLock lock = new ReentrantLock();
private final Condition notEmpty = lock.newCondition();
private final Queue<OrderEvent> queue = new ArrayDeque<>();

public void put(OrderEvent event) {
    lock.lock();
    try {
        queue.offer(event);
        notEmpty.signal();
    } finally {
        lock.unlock();
    }
}

public OrderEvent take() throws InterruptedException {
    lock.lock();
    try {
        // 必须用 while 而不是 if，防止虚假唤醒或被唤醒后条件再次不满足
        while (queue.isEmpty()) {
            notEmpty.await();
        }
        return queue.poll();
    } finally {
        lock.unlock();
    }
}
```

从数据结构上看，AQS 内部维护着两种队列：一条双向的**同步队列**（抢锁队列），以及零条或多条单向的**条件队列**（每个 `ConditionObject` 持有一条由 `firstWaiter` / `lastWaiter` 组成的单向链表）。调用 `condition.await()` 时，当前线程必须已持有锁，方法会先保存重入次数并彻底释放锁（将 `state` 归零并唤醒同步队列后继），再把当前线程封装成 `waitStatus = CONDITION(-2)` 的节点挂入条件队列尾部并 `park`；当另一线程调用 `condition.signal()` 时，AQS 会把条件队列的首节点**转移回同步队列尾部**，让它重新参与锁竞争，拿到锁后才会从 `await()` 返回。JDK 中的 `ArrayBlockingQueue` 正是通过 `notEmpty` 和 `notFull` 两个 `Condition` 实现生产者与消费者精准互唤的。日常业务开发里，直接复用 `BlockingQueue` 即可，无需手写底层等待队列。

## 读写分离与乐观读：`ReadWriteLock` 与 `StampedLock`

在读多写少的本地缓存场景中，如果用独占锁保护，所有并发读请求也会互相阻塞。`ReentrantReadWriteLock` 提供了“读读并发、读写互斥、写写互斥”的能力，它最巧妙的地方在于**用按位切分复用 AQS 的 32 位 `state`**：高 16 位记录所有线程持有读锁的总次数（每个线程各自的重入次数通过 `ThreadLocal<HoldCounter>` 记录），低 16 位记录写锁的重入次数。

```java
private final ReentrantReadWriteLock lock = new ReentrantReadWriteLock();
private final Map<Long, ProductSnapshot> cache = new HashMap<>();

public ProductSnapshot get(Long productId) {
    lock.readLock().lock();
    try {
        return cache.get(productId);
    } finally {
        lock.readLock().unlock();
    }
}

public void put(Long productId, ProductSnapshot snapshot) {
    lock.writeLock().lock();
    try {
        cache.put(productId, snapshot);
    } finally {
        lock.writeLock().unlock();
    }
}
```

使用读写锁时要牢记它的升降级规则：**支持锁降级**（持有写锁时再获取读锁，然后释放写锁，从而在不丢失数据可见性的前提下让其他读线程介入），但**不支持锁升级**（持有读锁时直接申请写锁会导致当前线程永久阻塞，形成自死锁）。另外，如果写操作占比很高、临界区极短，或者数据本身可以用 `ConcurrentHashMap` 承载，就不要硬套读写锁。

JDK 8 引入的 `StampedLock` 进一步针对“读极多、写极少”的场景做了极致优化。它**不基于 AQS 实现**，而是自己维护状态戳（stamp）与等待队列，提供写锁、悲观读锁和**乐观读**三种模式：

```java
long stamp = stampedLock.tryOptimisticRead();   // 无锁获取版本戳，不修改任何共享状态
ProductSnapshot snapshot = this.snapshot;

if (!stampedLock.validate(stamp)) {              // 校验读取期间是否发生过写操作
    stamp = stampedLock.readLock();              // 发生过写入，降级为悲观读锁重读
    try {
        snapshot = this.snapshot;
    } finally {
        stampedLock.unlockRead(stamp);
    }
}
```

乐观读全程不加锁、不写内存屏障修饰的共享计数器，彻底消除了多核 CPU 缓存行伪共享与总线风暴，性能表现最好。但它的使用门槛也很高：**不可重入**（同一线程重复加写锁会直接死锁）、不支持 `Condition`、解锁必须传入匹配的 `stamp`，且在阻塞等待时若被中断可能触发 CPU 飙升（需使用 `readLockInterruptibly` / `writeLockInterruptibly`）。普通业务代码通常不优先选用。

## `Lock` 与 `synchronized` 的选型与工程边界

把 `Lock` 和 [Java synchronized](/notes/java-backend/synchronized) 放在一起对照，选型边界会非常清晰：

| 对比维度 | `synchronized` | `Lock`（以 `ReentrantLock` 为例） |
| --- | --- | --- |
| 锁的释放方式 | JVM 自动释放（含异常路径） | 必须在 `finally` 中手动调用 `unlock()` |
| 底层实现机制 | 对象头 Mark Word + Monitor 锁升级 | Java 层 AQS（`state` + CLH 同步队列） |
| 非阻塞尝试 / 超时 | 不支持 | `tryLock()` / `tryLock(timeout, unit)` |
| 等待期间响应中断 | 不支持 | `lockInterruptibly()` |
| 公平性控制 | 仅非公平 | 构造器可选公平或非公平 |
| 条件等待队列 | 单一 `WaitSet`（`wait`/`notify`） | 支持创建多个独立 `Condition` |
| 代码复杂度 | 低，不易漏释放 | 较高，需严格遵守 `try-finally` |

工程里的务实原则是：**能用 `synchronized` 干净解决的并发问题，就不要为了显得高级而硬上 `Lock`**；只有明确需要 `tryLock` 超时降级、响应中断、多条件队列或读写分离时，再引入对应的 `Lock` 实现。关于 JMM 内存模型、CAS 原理和并发容器的全局视角，可以结合 [Java 并发深度](/notes/java-backend/java-concurrency) 一起理解。

最后必须划清本地锁在分布式后端系统中的能力边界：`ReentrantLock` 和 `synchronized` 都只对**当前单个 JVM 进程内的线程**生效。它们适合保护进程内本地缓存刷新、单机定时任务防重入、内存状态机切换等单机资源；但面对多实例部署下的订单防重、分布式库存扣减、支付回调幂等、MQ 重复消费，两台机器各自的 `ReentrantLock` 彼此完全看不见。跨节点的互斥必须交给数据库唯一索引、状态机条件更新（`UPDATE ... WHERE status = ?`）、幂等表，或者参考 [Redis 分布式锁故障场景](/notes/redis/distributed-lock-failover) 使用分布式锁。

同时，无论使用哪种锁，都要避开两个线上高频雷区：一是**切忌在持有锁期间发起 RPC、HTTP 或慢 SQL 调用**，外部调用一旦抖动，会把整条等待队列的业务线程全部拖死；二是**切忌在 `lock()` 之后存在未经过 `finally` 的早退路径**（例如 `if (invalid) return;` 写在 `try` 外面或忘了包 `try-finally`），一次异常分支就会让整把锁永久失效。

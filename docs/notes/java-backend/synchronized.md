---
title: Java synchronized
sidebarTitle: synchronized
---

# Java synchronized

多线程同时操作一个共享计数器 `count++` 时，哪怕代码看起来只有一行，在字节码和 CPU 层面其实拆成了“读取旧值 -> 加 1 -> 写回内存”三步。两个线程同时读到 `0`、各自加 1 后写回，最终结果变成 `1` 而不是 `2`，这就是典型的竞态条件（Race Condition）。

`synchronized` 是 Java 语言内置的互斥锁，用来保证**同一个 JVM 进程内**同一时刻只有一个线程能进入临界区。它用起来极其省心（异常时自动释放，绝不会忘写 `unlock`），但在面试和线上调优里，真正拉开差距的是你能不能讲透它背后的字节码指令、对象头 Mark Word、锁升级路径、HotSpot `ObjectMonitor` 以及工程上的锁粒度与分布式边界。

## 它锁的到底是谁？字节码怎么实现？

`synchronized` 锁的永远是某个具体对象的监视器（Monitor），三种写法的锁对象各不相同：
- **修饰普通实例方法**（`public synchronized void updateStock()`）：锁的是当前实例 `this`。
- **修饰静态方法**（`public static synchronized void refreshConfig()`）：锁的是当前类的 `Class` 对象。
- **修饰同步代码块**（`synchronized (lock)`）：锁的是括号里显式指定的对象引用。

如果两个线程锁的不是同一个对象（比如在方法里随手写了 `synchronized (new Object())` 每次都新建一个局部对象），那就完全没有互斥效果，等于没加锁。

把同步代码块编译成字节码（`javap -c`），可以看到编译器在临界区前后插入了成对的监视器指令：进入时执行 **`monitorenter`** 获取对象 Monitor，正常离开时执行一个 **`monitorexit`**，并且编译器还会额外在异常表（Exception Table）分支里生成第二个 **`monitorexit`**——这就是为什么临界区里哪怕抛了运行时异常，`synchronized` 也能保证 100% 释放锁、绝不会死锁。至于修饰整个方法的写法，字节码里没有 `monitorenter/exit`，而是在方法的访问标志上打了 **`ACC_SYNCHRONIZED`** 标记，由 JVM 方法调用分发逻辑隐式完成加解锁，底层机制完全一致。

## 对象头 Mark Word 与锁升级路径

早期 JDK 里的 `synchronized` 只要一加锁就直接调用操作系统的互斥量（Mutex），涉及用户态到内核态切换，非常笨重。从 JDK 6 开始，HotSpot 围绕“绝大多数锁在运行期其实根本没有激烈竞争”的统计规律，引入了**只升不降的渐进式锁升级体系**，而锁的实时状态就紧凑地复用存在每个 Java 对象头的 **Mark Word** 里：

| 锁状态 | 末尾锁标志位 | Mark Word 主要承载内容 |
| --- | --- | --- |
| **无锁** | `01`（偏向位 `0`） | 对象的 identity `hashCode`、GC 分代年龄 |
| **偏向锁** | `01`（偏向位 `1`） | 持有偏向的线程 ID、Epoch、分代年龄 |
| **轻量级锁** | `00` | 指向持有线程栈帧中 `Lock Record` 的指针 |
| **重量级锁** | `10` | 指向堆外/C++ `ObjectMonitor` 对象的指针 |
| **GC 标记** | `11` | 垃圾回收阶段临时标记 |

看懂这张表，就能秒答一个经典深挖题：**为什么一个对象一旦调用过 `System.identityHashCode()` 或默认 `hashCode()`，就再也无法进入偏向锁状态？** 因为 Mark Word 就那么 64 位，对象哈希码和偏向线程 ID 抢的是同一块存储空间；哈希码一旦算出来就必须永久保留在 Mark Word 里，腾不出地方存线程 ID，所以只能跳过偏向锁直接走轻量级锁。

<NoteFlow :steps="[
  { title: '1. 无锁状态', desc: '新创建对象默认无锁，Mark Word 存放分代年龄与按需生成的 hashCode' },
  { title: '2. 偏向锁（JDK 15 起默认废弃关闭）', desc: '单线程反复重入时，首次 CAS 写入线程 ID；后续只要核对 ID 是自己，零同步开销直接放行' },
  { title: '3. 轻量级锁', desc: '出现轻度交替竞争时，线程在栈帧建 Lock Record 拷贝 Mark Word，用 CAS 把对象头指向它；失败则自适应自旋重试' },
  { title: '4. 重量级锁', desc: '自旋耗尽或竞争激烈时膨胀为 ObjectMonitor，竞争失败的线程由操作系统 Mutex 挂起阻塞（park），省去 CPU 空转' }
]" />

关于**偏向锁**特别补充一个时代背景：当确实出现第二个线程来竞争偏向锁时，JVM 必须等到全局安全点（Safepoint）暂停持有线程来撤销偏向（Revoke Bias），在现代多线程高并发应用里，撤销偏向的 STW 成本反而常常高于收益。因此 **JDK 15（JEP 374）已经正式废弃并默认关闭了偏向锁**，如今的新版本里无锁对象遇到竞争基本直接走轻量级锁。

## 底层 `ObjectMonitor`、可重入与 JIT 锁优化

当锁膨胀到重量级锁时，Mark Word 指向 HotSpot C++ 实现的 **`ObjectMonitor`**，它内部靠四个核心字段调度所有线程：
- **`_owner`**：指向当前唯一持有锁的线程；
- **`_recursions`**：重入计数器。同一个线程在 `outer()` 持有锁后再次调用 `inner()`，`_recursions` 加 1，退出减 1，直到归零才真正释放并交出 `_owner`——这就是 `synchronized` 天然**可重入**的底层实现；
- **`_EntryList`**：阻塞等待抢锁的线程队列；
- **`_WaitSet`**：已经持有锁但主动调用了 `lock.wait()` 释放锁并挂起的线程队列。

这也解释了为什么 `wait()` / `notify()` / `notifyAll()` 必须在 `synchronized` 块内调用——它们操作的正是这把锁背后 `ObjectMonitor` 的 `_WaitSet` 和 `_EntryList`。写 `wait/notify` 时要牢记两条：用 `while (!ready)` 而不是 `if` 来防虚假唤醒；优先用 `notifyAll()` 防止只唤醒了不满足条件的线程导致信号丢失（当然，现代业务代码里绝大多数线程协作都直接用 `BlockingQueue`、`CountDownLatch` 或 `Condition`，极少手写原始 `wait/notify`）。

除了锁升级，JVM 的 JIT 即时编译器在运行期还会自动做两项强力优化：**锁消除**（通过逃逸分析发现某个锁对象绝不可能逃出当前方法被其他线程看见，比如方法内部的局部 `StringBuffer`，直接把加解锁字节码删掉）和**锁粗化**（发现循环里连续多次对同一个对象加锁解锁，干脆把锁合并到循环外层，减少反复加解锁开销）。

此外，依据 JMM 的监视器锁 happens-before 规则（详见 [Java 并发深度](/notes/java-backend/java-concurrency)），同一把锁的释放 happens-before 后续对它的获取，因此 `synchronized` 在保证互斥的同时，也天然保证了临界区内共享变量的**内存可见性**。

## 生产避坑：锁对象、锁粒度与分布式边界

写业务代码时，`synchronized` 踩坑几乎全集中在下面四类问题上：

1. **锁错了共享复用对象**：绝对不要锁 `String.valueOf(userId)`（字符串常量池可能被八竿子打不着的其他代码复用成同一把锁，导致莫名其妙的全局死锁）、不要锁 `Integer.valueOf(id)` / `Long`（`-128 ~ 127` 存在装箱缓存池复用，超范围又是新对象锁不住）、尽量不要直接锁 `this`（外部调用方拿到你的实例也能加锁干扰）或 `SomeService.class`（把整个类所有无关方法串行化）。最稳妥的做法是声明一个**私有不可变的专用锁对象**：`private final Object lock = new Object();`。
2. **锁粒度过大或锁内做慢 IO**：把整段“查数据库 + 调远程支付接口 + 落库”全包进一个 `synchronized` 方法里，一旦下游支付接口超时 5 秒，所有等待这把锁的业务线程全会被死死拖住。正确姿势是只锁住修改内存状态的极小临界区，把所有查库和远程调用全部移到锁外面。
3. **误把单机锁当分布式锁**：`synchronized` 的管辖范围严格止步于**单个 JVM 进程**。线上微服务只要部署了两台实例，实例 A 和实例 B 各自拥有独立的 JVM 和独立的 Monitor，同时扣库存或处理重复回调时根本互不感知。跨进程的并发防超扣与接口防重，必须靠 **MySQL 唯一约束 / 状态机条件更新、乐观锁版本号、[Redis 分布式锁](/notes/redis/distributed-lock) 或 MQ 按业务 key 串行消费**。
4. **什么时候换用 `Lock`？**：简单互斥、追求自动释放不写样板代码时，首选 `synchronized`（JDK 8+ 低中竞争下性能极佳）；只有当你明确需要**非阻塞尝试拿锁（`tryLock`）、带超时等待（`tryLock(timeout)`）、等待期间可响应中断（`lockInterruptibly`）、公平锁、读写分离（`ReadWriteLock`）或多个独立条件队列（`Condition`）**时，才切到 [Java Lock](/notes/java-backend/java-lock)。

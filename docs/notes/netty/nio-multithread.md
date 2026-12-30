---
title: Selector 多线程优化与概念剖析
sidebarTitle: 多线程优化与概念剖析
---

# 从单线程 Selector 到 boss / worker：多线程优化与概念剖析

单线程 Selector 服务端虽然已经能处理连接、半包和可写事件，但放到多核服务器上很快就会遇到两个限制：
1. 接收连接、读写数据和解析报文全挤在同一条线程里，只要某条连接的数据处理稍慢，同一 Selector 上的其他连接都要排队等待；
2. 多核 CPU 利用不起来，始终只有一个核心在忙。

这篇会把单线程 Selector 拆分成 **boss / worker 主从多线程模型**，复现跨线程直接 `register` 导致收不到数据的现象，再用 **`ConcurrentLinkedQueue` 任务队列 + `selector.wakeup()`** 解决它。理解了这套机制，后面看 Netty 的 `NioEventLoopGroup` 就能立刻对上号。

```text
boss 线程（1 个 Selector，专心只干 OP_ACCEPT 接客）
  │ 接到新连接 SocketChannel
  ├──▶ worker-0（独立线程 + 独立 Selector + 独立任务队列）：负责名下连接的 READ / WRITE
  ├──▶ worker-1（独立线程 + 独立 Selector + 独立任务队列）
  └──▶ worker-2（独立线程 + 独立 Selector + 独立任务队列）
```

## 01、先把 Worker 造出来：自带 Selector 和任务队列的专职工人

每个 **`Worker`** 实现了 **`Runnable`** 接口，本质上就是：**1 条专属线程 + 1 个专属 `Selector` + 1 个线程安全任务队列**。

```java
@Slf4j
public class Worker implements Runnable {

    private Selector selector;
    private final String name;
    private volatile boolean start = false; // 跨线程可见：标记 worker 是否已启动
    // 跨线程任务队列：boss 往里塞注册任务，worker 自己拿出来执行
    private final ConcurrentLinkedQueue<Runnable> queue = new ConcurrentLinkedQueue<>();

    public Worker(String name) {
        this.name = name;
    }

    /** 由 boss 线程调用：把新连接托付给本 worker */
    public void register(SocketChannel sc) throws IOException {
        if (!start) { // 懒初始化：第一条连接进来时才创建 Selector 并启动线程
            selector = Selector.open();
            new Thread(this, name).start();
            start = true;
        }
        // 不在 boss 线程直接调 sc.register()，而是打包成任务扔进队列！
        queue.add(() -> {
            try {
                sc.register(selector, SelectionKey.OP_READ, ByteBuffer.allocate(16));
            } catch (ClosedChannelException e) {
                e.printStackTrace();
            }
        });
        // 【关键】立刻叫醒可能正在 selector.select() 里睡大觉的 worker
        selector.wakeup();
    }

    @Override
    public void run() {
        while (true) {
            try {
                selector.select(); // 阻塞等 IO 事件，或者被 wakeup() 唤醒

                // ① 先把队列里积压的任务一口气全跑完（在这里才真正执行 register）
                Runnable task;
                while ((task = queue.poll()) != null) {
                    task.run();
                }

                // ② 再处理本轮就绪的 IO 事件
                Iterator<SelectionKey> iter = selector.selectedKeys().iterator();
                while (iter.hasNext()) {
                    SelectionKey key = iter.next();
                    iter.remove();
                    if (key.isReadable()) {
                        SocketChannel channel = (SocketChannel) key.channel();
                        ByteBuffer buffer = (ByteBuffer) key.attachment();
                        int len = channel.read(buffer);
                        if (len == -1) {
                            key.cancel();
                            channel.close();
                            continue;
                        }
                        if (len > 0) {
                            buffer.flip();
                            System.out.println(Thread.currentThread().getName() + " 收到: "
                                    + StandardCharsets.UTF_8.decode(buffer));
                            buffer.clear();
                        }
                    }
                }
            } catch (IOException e) {
                e.printStackTrace();
            }
        }
    }
}
```

### 这一步新登场的类与关键字作用
- **`Runnable`**：Java 标准任务接口，这里让 `Worker` 自己承载线程循环体 `run()`。
- **`volatile`**：保证 `start` 字段的**内存可见性**，防止 boss 线程和 worker 线程读到过期的 CPU 缓存值。（顺便提醒：如果多个 boss 线程同时调 `register`，单纯 `volatile` 不防并发初始化竞态，生产里应该像 Netty 一样提前初始化好，或者用 `synchronized` / `AtomicBoolean` 兜底。）
- **`ConcurrentLinkedQueue<Runnable>`**：`java.util.concurrent` 包下的**无界线程安全非阻塞队列**（底层基于 CAS 链表）。boss 线程往里 `add()`、worker 线程往外 `poll()`，不用加重量级 `synchronized` 锁。
- **`ClosedChannelException`**：如果任务刚进队列、还没来得及被 worker 执行，客户端就把连接断开了，此时 `sc.register()` 会抛这个受检异常。

> **为什么要用 `while ((task = queue.poll()) != null)` 而不是只 `poll()` 一次？**
> 高并发时可能瞬间涌进来 50 个新连接，如果每轮循环只取 1 个任务，剩下的 49 个连接要排到天荒地老。一口气清空队列，才是正经做法。

## 02、把 Boss 接起来：只管接客的“门迎经理”

```java
@Slf4j
public class Boss {
    public static void main(String[] args) throws IOException {
        Thread.currentThread().setName("boss");

        ServerSocketChannel ssc = ServerSocketChannel.open();
        ssc.configureBlocking(false);
        Selector boss = Selector.open();
        ssc.register(boss, SelectionKey.OP_ACCEPT);
        ssc.bind(new InetSocketAddress(8080));

        Worker worker = new Worker("worker-0"); // 先用一个 worker 演示

        while (true) {
            boss.select(); // boss 专心只等新连接
            Iterator<SelectionKey> iter = boss.selectedKeys().iterator();
            while (iter.hasNext()) {
                SelectionKey key = iter.next();
                iter.remove();
                if (key.isAcceptable()) {
                    SocketChannel sc = ssc.accept();
                    if (sc != null) {
                        sc.configureBlocking(false); // 再次提醒：新连接默认是阻塞的！
                        log.info("connected from {}", sc.getRemoteAddress());
                        worker.register(sc); // 甩给 worker 去管后续读写
                    }
                }
            }
        }
    }
}
```

## 03、踩坑现场：为什么 boss 直接调 `sc.register()` 会没反应？

很多同学看到 `Worker.register()` 里绕了一大圈又是队列又是 `wakeup()`，心里肯定嘀咕：「至于这么麻烦吗？我直接在 boss 线程里调一句 `sc.register(selector, OP_READ, ...)` 不香吗？」

来，咱们看看直接调用的真实实验时间线：

```text
320ms  worker: enter select()            ← worker 已经在 epoll_wait 里睡熟了
830ms  boss:   before register()
830ms  boss:   after register cost=1ms   ← 压根没报错！key 也真建出来了！
1150ms client: sending "hello"
2160ms boss done, worker alive=true      ← worker 依然死睡在 select() 里，根本没收到数据！
```

**底层发生了什么？**
在 JDK 的 `Selector` 实现里，不同线程调用 `register()` 虽然不会抛异常，但**正在阻塞中的 `select()` 并不保证立刻感知并唤醒监听集合的变动**（而且在老版本 JDK 上还可能和 `select()` 争抢 `publicKeys` / `selectedKeys` 的锁造成卡顿）。于是新连接明明登记上了，worker 却还在睡大觉，客户端发来的数据像石沉大海一样。

**这条血淋淋的教训，正是 Netty 架构铁律的来源：所有对某个 `Selector` 的操作（注册、修改 `interestOps`、取消、遍历），必须统统收归到它绑定的那个 `EventLoop` 线程自己手里执行！**

## 04、双剑合璧：任务队列 + `selector.wakeup()`

搞明白了病根，药方就特别清晰——**缺一不可**：
1. **`ConcurrentLinkedQueue` 任务队列**：保证「注册动作」是在 **worker 自己的线程**里串行执行的，跟 `select()` 天然无锁、绝不打架。
2. **`selector.wakeup()`**：保证「正在睡觉的 worker」能**立刻醒过来**去执行队列里的任务。

加上 `wakeup()` 后的真实时间线：

```text
180ms  worker: enter select()
690ms  boss:   enqueue register task + selector.wakeup()
690ms  worker: select() returned n=0     ← 注意！被 wakeup 叫醒返回 0，完全正常！
700ms  worker: run task                  ← 在 worker 线程里安全完成 register
700ms  worker: enter select()            ← 重新睡下去，这次已经把新连接纳入监控了
1000ms client: sending "hello"
1000ms worker: select() returned n=1     ← 秒收读事件！
1000ms worker: read=5 data=hello
```

> **底层原理揭秘：`wakeup()` 是怎么叫醒卡在操作系统 `epoll_wait` 里的线程的？**
> 在 Linux 上，JDK 打开一个 `Selector` 时，偷偷在内部创建了一对 **`eventfd`（或管道 `pipe`）**，并把它也悄悄注册进了这个 `epoll` 实例。当别的线程调用 `selector.wakeup()` 时，JDK 就往这个 `eventfd` 里写 1 个字节，内核瞬间认为「咦，这个 fd 可读了！」，立刻把正在 `epoll_wait` 睡眠的 worker 线程叫醒，返回 `0`（因为没有业务连接就绪）。

关于 `wakeup()` 的 4 个常见疑问，一张表全答清：

| 疑问 | 准确结论 |
| --- | --- |
| 如果 worker 此刻**没**在 `select()` 里，调 `wakeup()` 会怎样？ | 不会丢！JDK 内部有标记位，**下一次** `select()` 会立刻返回一次并清掉标记，绝不会丢唤醒信号 |
| 被唤醒时 `select()` 返回 `0` 是不是出错了？ | **完全正常！** 只是表示「没有就绪的 IO 事件」，千万别当异常处理或 `break` |
| `wakeup()` 线程安全吗？ | **完全安全**，可以在任意线程随便调用 |
| 连续调 10 次 `wakeup()` 会醒 10 次吗？ | 不会，会被合并成一次 |

## 05、一个 Worker 不够扛：多 Worker 轮询分配

把单个 `Worker` 扩展成一组 **`Worker[]`** 数组，配合 **`AtomicInteger`**（原子整型，线程安全的无锁自增计数器）做轮询（Round-Robin）：

```java
// boss 初始化：通常设为 CPU 核数（Netty 默认是 CPU 核数 * 2）
Worker[] workers = new Worker[Runtime.getRuntime().availableProcessors()];
for (int i = 0; i < workers.length; i++) {
    workers[i] = new Worker("worker-" + i);
}
AtomicInteger index = new AtomicInteger();

// 接到新连接时：取模轮询，把连接均匀摊派到各 worker
Worker worker = workers[Math.abs(index.getAndIncrement() % workers.length)];
worker.register(sc);
```

使用多 Worker 时，心里绷紧这 4 根弦：
1. **一条连接终身绑定一个 Worker**：别中途把连接从 `worker-0` 迁移到 `worker-1`，否则同一条连接的状态会被多线程并发修改。
2. **IO 线程安全 ≠ 业务共享容器线程安全**：不同 `worker` 线程之间如果共享一张「在线用户表」（比如聊天室里的 `userId → Channel`），**必须用 `ConcurrentHashMap`**，千万别用普通 `HashMap`。
3. **耗时阻塞业务别留在 Worker 线程里**：查库、调外部 HTTP 接口会把该 worker 名下的所有连接全拖垮，必须丢给独立的业务线程池。
4. **Worker 数量别拍脑袋开几百个**：高并发连接靠的是多路复用（一个 Worker 扛成千上万个连接），不是靠堆线程数。

## 06、顺手捋清两个面试高频概念

### 6.1 Stream（传统 IO）vs Channel（NIO）

| 对比维度 | Stream（`InputStream` / `OutputStream`） | Channel（`java.nio.channels.Channel`） |
| --- | --- | --- |
| **数据方向** | **单向**：输入流只读，输出流只写 | **双向**：同一个 `SocketChannel` 既能 `read` 又能 `write` |
| **数据载体** | 直接读写 `byte[]` | **必须经过 `ByteBuffer`**（为了支持零拷贝、分散读集中写） |
| **阻塞模式** | 只能阻塞 | 可阻塞、也可 `configureBlocking(false)` 设非阻塞 |
| **多路复用** | 不能注册到 `Selector` | 网络通道可注册到 `Selector` |

```text
Stream（单行道）：  [ InputStream ] ──▶ 你的程序 ──▶ [ OutputStream ]
Channel（双向车道）： 你的程序 ◀── read(ByteBuffer) / write(ByteBuffer) ──▶ Channel ──▶ 内核 Socket
```

底层 OS 的 Socket 文件描述符（fd）本来就是全双工双向的，NIO 的 `Channel` 只是更诚实地还原了它的本质。

### 6.2 阻塞 IO vs 非阻塞 IO

- **阻塞 IO**：发起 `read()` / `accept()` / `write()` 后，条件不满足时线程直接被操作系统挂起，直到就绪或出错才返回；
- **非阻塞 IO**：调用**立刻返回**，没就绪就通过返回值告诉你（`read()` 返回 `0`、`accept()` 返回 `null`、`write()` 返回 `0` 或部分写入）。

非阻塞模式配合 `Selector` 多路复用，才真正做到了既不阻塞等待也不空转消耗 CPU。下一篇 [IO 模型与零拷贝](./nio-io-models.md) 会把视角切到操作系统内核层面，讲清楚 `select / poll / epoll` 的差异和零拷贝原理。

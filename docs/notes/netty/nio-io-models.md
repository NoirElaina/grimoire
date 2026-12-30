---
title: IO 模型与零拷贝
sidebarTitle: IO 模型与零拷贝
---

# 四种 IO 模型与零拷贝：从「等数据」到「数一数拷贝了几次」

前面几篇基本都站在 Java 代码的视角讨论阻塞和非阻塞，这一篇把视角拉到 **Linux 操作系统内核**，把三个常被问到、做网络编程也绕不开的底层问题讲清楚：
1. BIO、非阻塞 NIO、IO 多路复用、AIO 这四种 IO 模型到底差在哪？
2. 同为多路复用，`select`、`poll`、`epoll` 为什么在海量连接下性能差距这么大？
3. 常说的「零拷贝（Zero-Copy）」到底省掉了哪几次拷贝？

## 01、四种 IO 模型：拆开「等数据」和「搬数据」两阶段看

在操作系统里，一次完整的网络读操作（比如 `read(socketFd, userBuf, size)`）永远分成**两个阶段**：
- **阶段一（等数据就绪）**：等网络包飞到网卡，经 DMA 写入**内核 Socket 接收缓冲区**；
- **阶段二（拷贝数据）**：把数据从**内核缓冲区**拷贝到**应用进程的用户态缓冲区**。

把这四个模型按两阶段排一排，一目了然：

| 模型 | 阶段一（等数据就绪） | 阶段二（内核 → 用户拷贝） | Java / OS 代表 | 线程模型 |
| --- | --- | --- | --- | --- |
| **阻塞 IO（BIO）** | 应用线程阻塞死等 | 阻塞拷贝（同步） | `InputStream`、传统 `Socket` | 一连接一线程 |
| **非阻塞 IO（裸 NIO）** | 不阻塞，但应用得疯狂轮询 | 就绪后再调 `read`，阻塞拷贝（同步） | `configureBlocking(false)` | 应用线程自己轮询 |
| **IO 多路复用** | 阻塞在 `select`/`epoll_wait` 帮一批连接一起等 | 通知就绪后，应用自己 `read` 拷贝（**同步**） | `Selector`（Linux `epoll`）、**Netty** | **Reactor**（少线程管海量连接） |
| **异步 IO（AIO）** | 发起调用立刻返回，内核等 | **内核在后台拷完，再回调通知应用（真异步）** | `Asynchronous*Channel`、`IOCP`、`io_uring` | **Proactor** 回调/Future |

用四句大白话记死它们：
- **阻塞 IO**：「饭没好？那我就站灶台边一直死等。」
- **非阻塞 IO**：「饭好了没？没好我走开，过一秒再回来问一次。」
- **IO 多路复用**：「老板（内核），这一桌 100 个人谁饭好了叫我，我再去端。」
- **异步 IO（AIO）**：「老板，饭好了麻烦帮我**直接端到桌上**，再叫我一声。」

> **破除面试头号误区**：
> - **阻塞 vs 非阻塞**：看的是发起系统调用后，**线程是不是原地卡住**（关注阶段一）；
> - **同步 vs 异步**：看的是**阶段二（数据从内核拷到用户空间）是谁动的手**——应用线程自己调 `read` 去拷就是同步，内核拷完才通知你就是异步。
> - **所以 IO 多路复用（`Selector` / `Netty`）本质上是「同步非阻塞 IO 模型」**，千万别嘴瓢说 Netty 用的是 AIO！

## 02、IO 多路复用底层：`select`、`poll`、`epoll` 到底差在哪？

多路复用（Multiplexing）的核心就是：**一个线程同时盯着一大堆文件描述符（fd）**。Linux 给了三个演进版本的系统调用：

| 对比维度 | `select` | `poll` | **`epoll`** |
| --- | --- | --- | --- |
| **最大 fd 数量上限** | 默认 **1024**（`FD_SETSIZE` 位图写死） | 无硬上限（链表/数组） | **无硬上限**（只受系统内存和 `ulimit -n` 限制） |
| **每次调用的用户→内核拷贝** | 每次都把**全部 fd 集合**从用户态拷进内核态 | 同 `select`，全量拷贝 | 内核维护红黑树，增删改靠 `epoll_ctl` **增量维护，无需反复全量拷贝** |
| **如何找到就绪的 fd** | 内核醒来后，用户态仍要**遍历全部 fd**，时间复杂度 **`O(n)`** | 同 `select`，**`O(n)`** | 内核维护**就绪双向链表（rdlist）**，`epoll_wait` 只返回真正就绪的 fd，时间复杂度 **`O(就绪数)`** |
| **触发模式** | 水平触发（LT） | 水平触发（LT） | 支持水平触发（LT）和**边缘触发（ET）** |

用人话总结 **`epoll` 为什么快**：
1. **底层数据结构妙**：内核里有一棵**红黑树**专门存所有关注的 fd（增删改都是 `O(log n)`，而且不用每次调用 `epoll_wait` 都重新从用户态拷一份），另有一条**就绪双向链表**专门存已经来数据的 fd（哪个网卡中断来了数据，内核回调函数自动把它塞进链表）。
2. **返回结果精准**：假如你有 10 万个长连接，但同一毫秒只有 5 个人发了消息，`select`/`poll` 还得让你遍历 10 万次找那 5 个；`epoll_wait` **直接把就绪链表里那 5 个端给你**！

### 顺手懂一下 LT（水平触发）vs ET（边缘触发）
- **LT（Level Triggered，水平触发，默认）**：只要内核接收缓冲区里**还有数据没读完**，下一轮 `epoll_wait` 就会继续提醒你。编程容错高，JDK `Selector` 默认用的就是它。
- **ET（Edge Triggered，边缘触发）**：只在缓冲区状态**从无到有变化的那一瞬间**通知你一次！所以你必须用非阻塞模式写 `while` 循环把缓冲区一口气读干，否则剩下的字节再也没人提醒你了（Netty 自带的 `EpollEventLoopGroup` 原生支持 ET 模式，性能比 JDK NIO 更猛）。

在 Linux 上，JDK 8 的 `Selector.open()` 默认创建的就是 **`EPollSelectorImpl`**。

## 03、异步 IO（AIO）：为什么 Netty 没选它？

JDK 7 在 `java.nio.channels` 包里引入了一整套 AIO 类：
- **`AsynchronousFileChannel`**：异步文件通道；
- **`AsynchronousServerSocketChannel` / `AsynchronousSocketChannel`**：异步网络通道；
- **`AsynchronousChannelGroup`**：AIO 底层回调线程池；
- 获取结果二选一：返回 **`Future<Integer>`**，或者传入 **`CompletionHandler<Integer, A>`** 完成回调接口。

**既然 AIO 听起来“最异步”，为什么 Netty 反而把 AIO 支持标记废弃、死守 `epoll` 呢？**
1. **Linux 底层不给力**：Windows 的 `IOCP` 是真·原生内核异步 IO，但 Linux 早期（`io_uring` 普及之前）的 POSIX AIO 非常拉胯，JDK 在 Linux 上的 AIO 实际上底层还是用 **线程池 + `epoll` 模拟的**，不仅没更快，反而多了线程切换开销；
2. **编程心智负担极重**：看下面第 05 节的代码就知道了——一层套一层的回调地狱，异常处理、超时取消、内存生命周期管理全得靠人肉维护。

## 04、零拷贝（Zero-Copy）：不是一次都不拷，而是少让 CPU 干苦力

一听「零拷贝」，很多人第一反应是：「数据从硬盘飞到网卡，真的 0 次拷贝？」

别被名字唬住了！**DMA（Direct Memory Access，直接内存访问）硬件拷贝依然老老实实存在**。零拷贝省掉的是：**让宝贵的 CPU 傻乎乎地在内核态和用户态之间搬运数据，以及无谓的用户态/内核态上下文切换！**

### 4.1 传统 `read + write`：4 次拷贝 + 4 次上下文切换

```text
① DMA 拷贝：磁盘 ──▶ 内核页缓存（PageCache）
② CPU 拷贝：页缓存 ──▶ 用户态缓冲区（JVM 堆内 byte[]）
③ CPU 拷贝：用户态缓冲区 ──▶ 内核 Socket 缓冲区
④ DMA 拷贝：Socket 缓冲区 ──▶ 网卡

上下文切换：read() 切进内核再切出（2 次） + write() 切进内核再切出（2 次） = 共 4 次！
```

你看，应用层一个字节没改，纯属把数据从内核搬到用户、又从用户搬回内核。

### 4.2 `mmap`（内存映射）：3 次拷贝 + 4 次切换

```java
FileChannel fileChannel = FileChannel.open(Paths.get("data.txt"), StandardOpenOption.READ);
// 把文件 PageCache 直接映射到用户虚拟地址空间，返回 MappedByteBuffer
MappedByteBuffer mapped = fileChannel.map(FileChannel.MapMode.READ_ONLY, 0, fileChannel.size());
```

用户进程和内核**共享同一块物理内存页**，省掉了「页缓存 → 用户缓冲区」这一次 CPU 拷贝（剩 2 次 DMA + 1 次 CPU）。像 **RocketMQ** 的 `CommitLog` 文件写入就是靠 `mmap` 飞起来的。缺点是 `MappedByteBuffer` 释放时机依赖 GC/`Cleaner`，不太可控。

### 4.3 `sendfile`（`FileChannel.transferTo`）：2 次 DMA + 0 次 CPU 拷贝 + 2 次切换

```java
try (FileChannel from = new FileInputStream("data.txt").getChannel();
     SocketChannel to = SocketChannel.open(new InetSocketAddress("127.0.0.1", 9090))) {
    long position = 0;
    long size = from.size();
    // 【大文件必循环】Linux sendfile 单次最多约传 2GB，非阻塞写也可能只发出一部分
    while (position < size) {
        long n = from.transferTo(position, size - position, to);
        if (n <= 0) break;
        position += n;
    }
}
```

```text
① DMA 拷贝：磁盘 ──▶ 内核 PageCache
② DMA Gather 拷贝：PageCache ──▶ 网卡（需要网卡支持 scatter-gather；不支持则退化为 1 次 CPU 拷贝到 Socket 缓冲区）
全程数据根本不进用户态、不进 JVM！
```

**Kafka** 和 **Nginx** 发静态文件快到飞起，核心杀招之一就是 `sendfile`。Netty 里把它封装成了 **`FileRegion`（`DefaultFileRegion`）**，传大文件直接写它就行，千万别把大文件读进 `ByteBuf`！

### 4.4 一张表总览：OS 层零拷贝 vs Netty 应用层零拷贝

| 方案 | 拷贝次数 | 上下文切换 | 数据经过用户态？ | 典型场景 / 代表框架 |
| --- | --- | --- | --- | --- |
| 传统 `read + write` | 4（2 DMA + 2 CPU） | 4 | 是 | 普通小文件读写 |
| `mmap + write` | 3（2 DMA + 1 CPU） | 4 | 虚拟映射共享 | 大文件随机读写（RocketMQ） |
| **`sendfile`（`transferTo`）** | **2（2 DMA + 0 CPU）** | **2** | **否** | 文件直发 Socket（Kafka、Nginx、Netty `FileRegion`） |
| **`DirectByteBuffer`** | 省掉堆内→堆外拷贝 | — | 在堆外内存 | Netty 网络 IO（配合池化避免分配慢） |
| **Netty `slice` / `CompositeByteBuf`** | **应用层 0 内容拷贝** | — | 内存视图共享/组合 | 协议头体拼装、帧拆包 |

## 05、动手体验一下 AIO：感受「回调地狱」长啥样

### 5.1 `AsynchronousFileChannel` 异步读文件

```java
public class TestAioFileRead {
    public static void main(String[] args) throws Exception {
        Path path = Paths.get("data.txt");
        AsynchronousFileChannel channel = AsynchronousFileChannel.open(path, StandardOpenOption.READ);

        // 方式 1：返回 Future<Integer>，先干别的，需要结果时 future.get() 阻塞取
        ByteBuffer buffer = ByteBuffer.allocate(1024);
        Future<Integer> future = channel.read(buffer, 0);
        System.out.println("发起读请求后，主线程没卡住，继续干别的事...");
        Integer len = future.get();
        buffer.flip();
        System.out.println(StandardCharsets.UTF_8.decode(buffer));

        // 方式 2：传入 CompletionHandler 回调（真正异步风格）
        ByteBuffer buffer2 = ByteBuffer.allocate(1024);
        channel.read(buffer2, 0, buffer2, new CompletionHandler<Integer, ByteBuffer>() {
            @Override
            public void completed(Integer result, ByteBuffer attachment) {
                attachment.flip();
                System.out.println("异步回调收到数据: " + StandardCharsets.UTF_8.decode(attachment));
            }

            @Override
            public void failed(Throwable exc, ByteBuffer attachment) {
                exc.printStackTrace();
            }
        });

        Thread.sleep(1000); // 演示用：等待后台回调执行
    }
}
```

### 5.2 `AsynchronousServerSocketChannel` 回调版 Echo Server

```java
public class AioEchoServer {
    public static void main(String[] args) throws Exception {
        AsynchronousServerSocketChannel server = AsynchronousServerSocketChannel.open();
        server.bind(new InetSocketAddress(8080));

        server.accept(null, new CompletionHandler<AsynchronousSocketChannel, Object>() {
            @Override
            public void completed(AsynchronousSocketChannel client, Object attachment) {
                server.accept(null, this); // 必须继续挂下一个 accept 监听！
                ByteBuffer buffer = ByteBuffer.allocate(1024);
                client.read(buffer, buffer, new CompletionHandler<Integer, ByteBuffer>() {
                    @Override
                    public void completed(Integer len, ByteBuffer buf) {
                        if (len == -1) { close(client); return; }
                        buf.flip();
                        client.write(buf, buf, new CompletionHandler<Integer, ByteBuffer>() {
                            @Override
                            public void completed(Integer written, ByteBuffer b) {
                                b.clear();
                                client.read(b, b, this); // 回调套回调...
                            }
                            @Override
                            public void failed(Throwable exc, ByteBuffer b) { close(client); }
                        });
                    }
                    @Override
                    public void failed(Throwable exc, ByteBuffer buf) { close(client); }
                });
            }
            @Override
            public void failed(Throwable exc, Object attachment) { exc.printStackTrace(); }
        });

        Thread.currentThread().join();
    }

    private static void close(AsynchronousSocketChannel client) {
        try { client.close(); } catch (Exception ignored) { }
    }
}
```

看到这种层层嵌套的 `CompletionHandler`（而且每层都必须配齐 `completed` 和 `failed`），也就很容易理解为什么 Java 生态最终更青睐 Netty 的 **NIO 多路复用 + `Pipeline` 责任链** 架构。

到这里，NIO 基础部分的 6 篇文章就全部串联完毕了：`Channel`、`ByteBuffer`、`Selector`、消息边界、可写事件、boss/worker、多路复用内核机制与零拷贝都已经铺好。接下来可以进入 [Netty 入门](./netty-basics.md)，对照看看 Netty 是如何把这些底层工作封装成一套简洁框架的。

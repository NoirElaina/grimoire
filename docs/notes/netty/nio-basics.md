---
title: NIO 基础与 Selector
sidebarTitle: NIO 基础
---

# NIO 基础与 Selector：从一个线程怎么照看一堆连接说起

如果你写过传统的 `ServerSocket` + `Socket`（也就是常说的 BIO）网络程序，大概都很熟悉那种写法：服务端每 `accept()` 到一个客户端连接，就新开一个线程守着它读数据。

客户端只有几个的时候，这种做法既直观又省事。但如果换成即时通讯或推送系统，同时连上来 **1 万个客户端**，而且大多数连接平时只是挂着不发消息，一连接一线程的模式立刻就会撑不住：每个 JVM 线程默认占用约 **1MB 栈内存**，1 万个线程光栈空间就要吃掉近 **10GB**；更严重的是，CPU 核心数有限，操作系统把大量时间都花在线程上下文切换（保存寄存器、切换内核栈、缓存失效）上，真正处理业务的时间所剩无几。

**NIO（Non-blocking IO，非阻塞 IO）** 要解决的核心问题就在这里：不再让线程死守在某一条连接上干等数据，而是交给操作系统统一盯着所有连接，哪个连接真正有数据就绪了，再唤醒线程去处理。

这篇文章按「三大组件 → 服务器四版演进 → Selector 最小骨架 → 消息边界 → 可写事件 → boss/worker 雏形 → IO 模型与零拷贝 → 文件编程」的顺序，把 NIO 的整体脉络和涉及的核心类讲清楚。`ByteBuffer` 的指针流转细节较多，单独拆在 [ByteBuffer 核心方法](./bytebuffer.md) 中展开。

## 01、三大组件：Channel、Buffer 和 Selector

NIO 的网络编程模型并不复杂，核心角色就三个：**`Channel`（通道）**、**`Buffer`（缓冲区）** 和 **`Selector`（多路复用器）**。理清它们各自的职责，后面的代码基本都是这三者的组合。

### 1.1 Channel：双向的数据大动脉

传统 IO（BIO）里用的是 `InputStream` 和 `OutputStream`——它们是**单向的流**，就像单行道：想读就开输入流，想写就开输出流。

而 NIO 里的 `Channel`（位于 `java.nio.channels` 包）是一条**双向通道**，既能读数据，也能写数据，而且支持非阻塞读写和操作系统级零拷贝。这一篇里常见的 `Channel` 家族成员有这些：

| 类 / 接口 | 所在包 | 作用与定位 |
| --- | --- | --- |
| `Channel` | `java.nio.channels` | 所有通道的顶层接口，定义了 `isOpen()` 和 `close()` 等最基本能力 |
| `FileChannel` | `java.nio.channels` | **文件通道**，负责本地文件的读写、内存映射（`map`）和文件间零拷贝传输（`transferTo`）。注意它**不支持非阻塞模式**，不能注册到 `Selector` 上 |
| `ServerSocketChannel` | `java.nio.channels` | **服务端监听通道**，相当于 BIO 里的 `ServerSocket`，专门在某个端口蹲点，接收新的 TCP 连接 |
| `SocketChannel` | `java.nio.channels` | **TCP 连接通道**，相当于 BIO 里的 `Socket`，代表一条已经建立好的客户端—服务端连接，负责真正的读写数据 |
| `DatagramChannel` | `java.nio.channels` | **UDP 通道**，用于收发无连接的 UDP 数据报 |

### 1.2 Buffer：数据的中转仓库

在 NIO 的世界里，有一条铁律：**数据不能直接从 `Channel` 读进你的 `String` 或 `byte[]`，必须先经过 `Buffer`（缓冲区）倒一手**。

经典的读写动作就两句：
- `channel.read(buffer)`：从通道读数据，**写进** Buffer 里；
- `channel.write(buffer)`：从 Buffer 读出数据，**写进**通道里。

最常用的缓冲类家族成员：

| 类 | 作用与特点 |
| --- | --- |
| `Buffer` | 抽象父类，定义了四个核心指针（`mark`、`position`、`limit`、`capacity`）以及 `flip()`、`clear()`、`rewind()`、`mark()`、`reset()` 等通用方法 |
| `ByteBuffer` | 最核心的字节缓冲区（网络传输最终都是字节），下面有堆内和堆外两种实现 |
| `HeapByteBuffer` | `ByteBuffer.allocate(n)` 创建的实现类，底层是 JVM 堆内的 `byte[]` 数组，受 GC 管理 |
| `DirectByteBuffer` | `ByteBuffer.allocateDirect(n)` 创建的实现类，底层是**操作系统堆外直接内存**，网络 IO 时能少一次内存拷贝 |
| `MappedByteBuffer` | `FileChannel.map()` 创建的内存映射缓冲区（继承自 `ByteBuffer`），把文件直接映射到进程虚拟地址空间，底层靠 `mmap` 实现 |

### 1.3 Selector：一个线程管一万个连接的“总调度员”

如果说 `Channel` 是高速公路、`Buffer` 是拉货的卡车，那 `Selector`（多路复用器）就是坐在监控室里的**总调度员**。

没有 `Selector` 之前，线程想检查 1000 个连接谁来了数据，就得写个 `for` 循环挨个去问，CPU 白白空转。有了 `Selector` 之后，你把这 1000 个 `Channel` 全注册到 `Selector` 上，顺便留个话：「老哥，A 连接有新数据叫我，B 连接能写数据叫我，服务端端口有新客人来敲门也叫我。」然后线程就可以安心在 `selector.select()` 这里睡大觉，**直到操作系统（底层 `epoll` / `select` / `poll`）真的检测到至少有一个连接就绪了，才把线程叫醒**，返回对应的 `SelectionKey` 集合。

```text
Selector 线程（一个事件循环搞定所有连接）
  ├─ ServerSocketChannel   OP_ACCEPT → accept() 出新 SocketChannel，设非阻塞再注册进来
  ├─ SocketChannel         OP_READ   → channel.read(buffer) 把内核数据读进缓冲区
  ├─ SocketChannel         OP_WRITE  → 上次发送缓冲区满了没写完的数据，趁有空位继续写
  └─ key.cancel() / close()          → 对端断开或出错，清理连接资源
```

这里顺便认识 **`SelectionKey`**（`java.nio.channels.SelectionKey`）：它就像**通道在 Selector 上办的“登记卡”**，里面记录着：
- 这个通道是谁（`key.channel()`）；
- 它关心哪些事件（`interestOps()`）；
- 这一轮到底哪些事件就绪了（`readyOps()` / `isAcceptable()` / `isReadable()` / `isWritable()` / `isConnectable()`）；
- 你顺手挂在它身上的“行李/附件”（`key.attachment()`，通常是该连接专属的 `ByteBuffer` 或会话对象）。

它关心的事件只有四类（都是位掩码常量，可以用 `|` 组合）：
- `SelectionKey.OP_ACCEPT`（16）：服务端有新连接可以接收了；
- `SelectionKey.OP_CONNECT`（8）：客户端发起的异步连接建好了；
- `SelectionKey.OP_READ`（1）：通道里有数据可读了（注意：对端正常关闭 `FIN` 也会触发可读，且 `read()` 返回 `-1`）；
- `SelectionKey.OP_WRITE`（4）：内核发送缓冲区还有空位，可以写数据了。

需要注意的是，**`Selector` 必须配合非阻塞模式使用**。如果把处于阻塞模式的 `Channel` 注册到 `Selector`，JDK 会直接抛出 `IllegalBlockingModeException`。

## 02、服务器设计四版演进

认识完三大组件，再看服务端架构的演进路线会很顺理成章——每一版都是为了解决上一版在并发场景下暴露出的瓶颈：

| 版本 | 架构模型 | 处理方式 | 主要瓶颈 |
| --- | --- | --- | --- |
| **V1 单线程阻塞** | BIO | 一个线程 `accept()` 后，串行 `read()` / `write()` | 只要一个客户端连上不发数据（阻塞在 `read`），后续新连接全部排队卡死 |
| **V2 多线程阻塞** | BIO | 主线程 `accept()`，每来一个连接 `new Thread()` | 连接数上千上万后，线程栈内存占用极高，CPU 上下文切换开销巨大 |
| **V3 线程池阻塞** | BIO | 用固定大小线程池（`ExecutorService`）限制线程数 | 内存可控了，但本质仍是阻塞模型：并发活跃连接数受限于线程数，长连接场景很快耗尽线程 |
| **V4 Selector 非阻塞** | NIO 多路复用 | 一个线程通过 `Selector` 监听所有连接，就绪再处理 | 编程复杂度高，边界问题多（半包、扩容、`OP_WRITE` 空转、跨线程注册），Netty 正是封装这一层的框架 |

从「一连接一线程」走向「一线程管理多连接」，这就是 NIO 和 Netty 出现的根本动因。

## 03、Selector 非阻塞服务端最小骨架

先看一段可以直接跑起来的最小服务端代码，随后逐个拆解里面涉及的类和容易出错的细节：

```java
public class SelectorServer {
    public static void main(String[] args) throws IOException {
        // 1. 打开一个 Selector 多路复用器（在 Linux 上底层会创建 epoll 实例）
        Selector selector = Selector.open();

        // 2. 打开服务端监听通道，绑定 8080 端口，并设为非阻塞模式
        ServerSocketChannel ssc = ServerSocketChannel.open();
        ssc.bind(new InetSocketAddress(8080));
        ssc.configureBlocking(false);

        // 3. 把服务端通道注册到 Selector 上，只关心「有新连接进来」事件
        ssc.register(selector, SelectionKey.OP_ACCEPT);

        // 4. 开启事件循环
        while (true) {
            // 阻塞等待，直到至少有一个 Channel 上有事件就绪（不忙等，几乎不占 CPU）
            selector.select();

            // 5. 拿到本轮所有就绪的 SelectionKey 集合，开始逐个处理
            Iterator<SelectionKey> iter = selector.selectedKeys().iterator();
            while (iter.hasNext()) {
                SelectionKey key = iter.next();
                iter.remove(); // 【关键】先从就绪集合里移除，防止下一轮重复处理

                if (key.isAcceptable()) {
                    // 有新客户端来敲门了
                    ServerSocketChannel server = (ServerSocketChannel) key.channel();
                    SocketChannel sc = server.accept();
                    if (sc == null) {
                        continue; // 非阻塞模式下没连接时 accept() 会返回 null
                    }
                    sc.configureBlocking(false); // 【关键】新连接默认仍是阻塞的，必须再设一次！
                    // 注册读事件，并把该连接专属的 ByteBuffer 作为附件挂在 SelectionKey 上
                    sc.register(selector, SelectionKey.OP_READ, ByteBuffer.allocate(16));
                } else if (key.isReadable()) {
                    // 某个老连接有数据可读了（或者对方断开连接了）
                    SocketChannel sc = (SocketChannel) key.channel();
                    ByteBuffer buffer = (ByteBuffer) key.attachment();
                    int n = sc.read(buffer);
                    if (n == -1) {
                        // 返回 -1 代表对端正常关闭（收到了 TCP FIN 包）
                        key.cancel();
                        sc.close();
                        continue;
                    }
                    if (n > 0) {
                        buffer.flip(); // 从写模式切换到读模式
                        // 这里解析业务数据……
                        buffer.clear(); // 或者在半包场景下用 compact()
                    }
                }
            }
        }
    }
}
```

### 这一段代码里登场的类与方法清单

| 类 / 接口 | 在这里的作用 |
| --- | --- |
| `Selector` | 多路复用器。`Selector.open()` 创建实例（Linux 上底层默认是 `EPollSelectorImpl`，内部持有一个 `epoll` fd）；`select()` 阻塞等待就绪事件；`selectedKeys()` 返回就绪的 `SelectionKey` 集合 |
| `ServerSocketChannel` | 服务端监听通道。`open()` 创建、`bind()` 绑定端口、`configureBlocking(false)` 切换非阻塞、`accept()` 接收新连接 |
| `InetSocketAddress` | `java.net` 包下的 IP + 端口地址封装类，这里 `new InetSocketAddress(8080)` 表示绑定本机所有网卡的 8080 端口 |
| `SocketChannel` | 客户端连接通道，由 `server.accept()` 返回，用于后续非阻塞读写数据 |
| `SelectionKey` | 通道在 `Selector` 上的注册凭证，封装了事件常量（`OP_ACCEPT` / `OP_READ` / `OP_WRITE` / `OP_CONNECT`）、就绪判断方法（`isAcceptable()` / `isReadable()`）、附件存取（`attachment()` / `attach()`）以及注销方法（`cancel()`） |
| `Iterator<SelectionKey>` | 遍历 `selectedKeys()` 集合的迭代器，这里必须用迭代器而不是增强 `for` 循环，因为我们需要在遍历时调用 `iter.remove()` 安全移除已处理的 key |
| `ByteBuffer` | 存放读到数据的字节缓冲区，作为 `attachment` 跟着每个连接走，避免多个连接的数据串台 |

### 这段代码里藏着的 5 个新手必踩大坑

1. **注册前必须 `configureBlocking(false)`**：阻塞模式下调 `register()` 直接抛 `IllegalBlockingModeException`。而且最阴险的是——**`ServerSocketChannel.accept()` 返回的 `SocketChannel` 默认依然是阻塞模式**，哪怕服务端通道是非阻塞的！所以你必须对每一个新 `sc` 再单独调一次 `sc.configureBlocking(false)`。
2. **非阻塞 `accept()` 要判空**：万一被惊醒后连接已经被别处处理或取消，非阻塞模式下 `accept()` 会返回 `null`，不判空下一行就是 `NullPointerException`。
3. **处理完的 `key` 必须 `iter.remove()`**：底层 `Selector` 有两张主要的表——`keys`（所有已注册的通道集合）和 `selectedKeys`（本轮就绪的通道集合）。**`Selector` 只往 `selectedKeys` 里加东西，从不主动帮你删！** 你如果不手动 `iter.remove()`，下一轮 `select()` 返回时，上次那个老 `key` 还赖在集合里，代码就会对着根本没有新连接/新数据的通道反复执行 `accept()` 或 `read()`。
4. **`key.cancel()` 不是立刻生效**：调 `key.cancel()` 只是把这个 `key` 丢进内部一个叫 `cancelledKeys` 的待取消集合，真正把它从操作系统 `epoll` 监听列表里摘掉、从 `keys` 集合里删除，要等到**下一次 `select()`**。另外，如果客户端正常关闭（`read` 返回 `-1`）或异常断开，你不 `cancel() + close()`，这个通道的可读事件就会永远处于就绪状态，导致 `select()` 无限立刻返回，CPU 直接飙到 100%！
5. **事件处理是单线程串行的**：别被「事件驱动」四个字忽悠了——`while (true)` 里就这一个线程。如果你在 `if (key.isReadable())` 分支里去查数据库、调远程 HTTP 接口，哪怕只卡 500 毫秒，**这 500 毫秒内这台 Selector 上的所有连接都得干瞪眼**。

如果你想看阻塞模式和非阻塞模式在 IDEA 调试下的真实停顿现象，以及 `accept` / `cancel` / `read` / `remove` 的完整避坑模板，直接跳去 [阻塞/非阻塞与 Selector 实战](./nio-selector.md)。

## 04、消息边界：TCP 只管字节按序到达，不管「一条一条」

好，骨架跑起来了，你以为能收工了？马上第一个大麻烦就找上门了：**`sc.read(buffer)` 读回来的东西，算不算一条完整的消息？**

答案是：**根本不算！**

因为在底层操作系统眼里，**TCP 是面向字节流的协议（Byte Stream），它根本没有“消息”的概念**。它只保证你发出的字节按顺序、不丢不重地到达对方内核缓冲区。你客户端连发两句 `"hello"` 和 `"world"`，服务端可能一次全读到 `"helloworld"`（**黏包**）；你客户端发一句 100 字节的话，服务端可能第一次只读到 30 字节，第二次才读到剩下 70 字节（**半包**）。

想解决消息边界，应用层协议就得自己定规矩怎么“切菜”，常见的就三种套路：

| 方案 | 切分规矩 | 优点 | 缺点 |
| --- | --- | --- | --- |
| **固定长度** | 每条消息固定 N 字节（不足补空） | 解析最简单 | 浪费带宽，消息长短不一时很难定 N |
| **分隔符** | 用 `\n`、`\r\n` 等特殊字符结尾 | 适合文本协议，人眼好调试 | 消息正文里不能直接出现分隔符（需要转义） |
| **长度字段（TLV 变体）** | 协议头里先放一个 4 字节整数写明消息体长度：`[length][body]` | **最通用、性能好、二进制友好** | 需要写状态机保留半包、处理超长扩容 |

工业界最常用的就是「长度字段 + `key.attach(buffer)`」：给每个连接挂一个专属 `ByteBuffer` 附件，读不够一条消息就先存着，等下次可读事件来了接着往后拼；如果缓冲区装不下一条大消息了，就扩容 2 倍再把旧数据拷过去：

```java
// 给每个新连接挂一个专属的附件 buffer（初始容量 16 字节）
sc.register(selector, SelectionKey.OP_READ, ByteBuffer.allocate(16));

// 读事件触发时：
ByteBuffer buffer = (ByteBuffer) key.attachment();
int n = sc.read(buffer);
if (n > 0) {
    buffer.flip(); // 写 → 读
    // 尝试解析完整消息……
    buffer.compact(); // 【关键】把没读完的半包挪到开头，切回写模式
    if (buffer.position() == buffer.limit()) {
        // 说明一整块 buffer 都塞满了半包，一点空间没剩，必须扩容！
        buffer = expand(buffer);
    }
    key.attach(buffer); // 如果是新扩容的 buffer，必须重新挂回 SelectionKey
}

private static ByteBuffer expand(ByteBuffer buffer) {
    ByteBuffer bigger = ByteBuffer.allocate(buffer.capacity() * 2);
    buffer.flip();
    bigger.put(buffer);
    return bigger;
}
```

这里千万记住一个细节：**附件 `buffer` 平时待命时一定要保持「写模式」**（`position` 指向下一个可以追加写入的位置）。读事件来时 `read()` 直接往后追加；解析前 `flip()` 切读；解析完还有半包就用 **`compact()`** 挪到开头并切回写模式。谁要是在这手滑写了个 `clear()`，没凑齐的半包当场就给逻辑清空、彻底丢失了。

完整的多条黏包循环、半包 `mark/reset` 回退、扩容时机和会话对象设计，咱们放在 [消息边界与可写事件](./nio-boundary.md) 里手把手推演。

## 05、写不完怎么办？认识 OP_WRITE 的“坏脾气”

读的时候会遇到半包，写的时候一样会遇到**写不完**！

在非阻塞模式下，`sc.write(buffer)` **绝不保证一次把 buffer 里的所有字节全发出去**。操作系统内核给每个 TCP 连接分配的发送缓冲区（`SO_SNDBUF`）大小是有限的；如果对方接收慢、或者你一次性往外灌 10MB 大数据，内核发送缓冲区很快就被塞满了，这时 `sc.write(buffer)` 可能只写进去一半，甚至直接返回 `0`。

这时候你有两个绝对不能干的蠢事：
- ❌ 写个 `while (buffer.hasRemaining()) sc.write(buffer);` 死循环硬等——直接把整个 Selector 线程卡死，所有其他连接全完蛋；
- ❌ 忽略返回值直接丢掉剩下的数据——消息直接残废。

**标准解法是：给每个连接配一个待写队列 `Deque<ByteBuffer>`，写不完才注册 `OP_WRITE`，写完立刻取消！**

```java
// 业务要发数据时调用：先把数据塞进该连接的待写队列，尝试立刻写一次
public void write(SelectionKey key, ByteBuffer buffer) throws IOException {
    SocketChannel sc = (SocketChannel) key.channel();
    Deque<ByteBuffer> queue = (Deque<ByteBuffer>) key.attachment();
    queue.add(buffer);
    // 先尽量趁热把队列里的数据直接写出去（避免多绕一轮 Selector）
    while (!queue.isEmpty()) {
        ByteBuffer buf = queue.peek();
        sc.write(buf);
        if (buf.hasRemaining()) {
            // 缓冲区满了没写完 → 用位或 | 加上 OP_WRITE 关注，等内核腾出空位通知我
            key.interestOps(key.interestOps() | SelectionKey.OP_WRITE);
            return;
        }
        queue.poll(); // 这一块彻底写完了，出队
    }
}

// 当 Selector 通知可写事件触发时：
if (key.isWritable()) {
    SocketChannel sc = (SocketChannel) key.channel();
    Deque<ByteBuffer> queue = (Deque<ByteBuffer>) key.attachment();
    while (!queue.isEmpty()) {
        ByteBuffer buf = queue.peek();
        sc.write(buf);
        if (buf.hasRemaining()) {
            break; // 发送缓冲区又满了，停下来等下一轮可写事件
        }
        queue.poll();
    }
    if (queue.isEmpty()) {
        // 【关键】队列空了必须用 & ~ 取消 OP_WRITE！不然 CPU 100% 空转
        key.interestOps(key.interestOps() & ~SelectionKey.OP_WRITE);
    }
}
```

这里用到了两个类：`Deque<ByteBuffer>`（双端队列，常用实现 `ArrayDeque` 或 `LinkedList`，保证同一条连接的发送消息严格先进先出不乱序）。

**为什么要反复强调「写完立刻取消 `OP_WRITE`」？**
因为对于一条正常的 TCP 连接来说，绝大多数时间内核发送缓冲区都是**有空位（可写）**的！只要你关注了 `OP_WRITE`，哪怕你手里压根没数据要发，`selector.select()` 每一轮都会秒返回告诉你“哎呀！这个连接可写啦！”，你的死循环就会疯狂空转，CPU 直接拉满 100%。

而且注意位运算写法：
- 加关注用 `key.interestOps() | SelectionKey.OP_WRITE`（保留原有的 `OP_READ`）；
- 取消关注用 `key.interestOps() & ~SelectionKey.OP_WRITE`（精准抹掉 `OP_WRITE` 位，千万别直接 `interestOps(0)` 把 `OP_READ` 也干掉了）。

## 06、单 Selector 扛不住了：boss / worker 模型雏形

前面咱们一个 Selector 既接新连接（`ACCEPT`），又干读写（`READ`/`WRITE`），连接一多、服务器又是 8 核 16 核的，这一个线程累到冒烟，其他 15 个核却在旁边嗑瓜子围观，这显然不行。

优化思路特别朴素——**按职责分家**：

```text
boss 线程（1 个 Selector）：只干一件事——OP_ACCEPT 接客人
  └─ 接到新 SocketChannel → 塞进某个 worker 的 ConcurrentLinkedQueue 任务队列 → 调 wakeup() 叫醒它

worker 线程（N 个 Selector，通常等于 CPU 核数或 2 倍）：各自管一批连接的 READ / WRITE
  └─ 循环：先执行任务队列里的注册任务 → selector.select() → 处理自己名下连接的 IO 事件
```

这里拆出了三个核心要点（**这其实就是 Netty 的 Reactor 主从多线程模型原模原样！**）：
1. **线程安全任务队列**：用 `ConcurrentLinkedQueue<Runnable>` 跨线程传任务。boss 不直接动 worker 的 `Selector`，而是打包一个「把新 `SocketChannel` 注册到 worker 的 `Selector`」的 `Runnable` 放进队列。
2. **必须调 `selector.wakeup()`**：如果 worker 此刻正阻塞在 `selector.select()` 里睡大觉，光往队列里放任务它是看不见的！`wakeup()` 在 Linux 底层会往一个内部 `eventfd`（或 pipe 管道）里写 1 个字节，操作系统瞬间把 worker 从睡眠中叫醒，去跑队列里的注册任务。
3. **注册必须在 worker 线程自己手里完成**：否则在 JDK 里很容易出现 boss 调 `sc.register(workerSelector, ...)` 和 worker 正在执行的 `workerSelector.select()` 抢同一把锁而死锁/卡住的现象。

完整的多 worker 轮询实现、跨线程注册卡死实验以及底层分析，见 [多线程优化与概念剖析](./nio-multithread.md)。

## 07、一张表分清阻塞与非阻塞：同一个 API，两种脾气

说了这么半天「阻塞」「非阻塞」，咱们把这几个 API 摆在一起对比一下，印象就死活忘不掉了：

| 方法调用 | 阻塞模式（默认） | 非阻塞模式（`configureBlocking(false)`） |
| --- | --- | --- |
| `ServerSocketChannel.accept()` | 没新连接就原地死等，线程挂起 | 没新连接**立刻返回 `null`** |
| `SocketChannel.read(buf)` | 没数据就原地死等 | 没数据**立刻返回 `0`**；对端断开返回 **`-1`** |
| `SocketChannel.write(buf)` | 内核发送缓冲区满了就原地死等 | 发送缓冲区满了**立刻返回 `0`**（或返回实际写进去的部分字节数） |
| 能否注册到 `Selector` | **不行**，抛 `IllegalBlockingModeException` | **必须**非阻塞才能注册 |

记住一句话：**阻塞模式下，线程卡在 IO 调用里等结果；非阻塞模式下，IO 调用立刻返回，靠「返回值 + Selector 事件通知」推进状态机。**

## 08、拉高视野：四种操作系统 IO 模型

跳出 Java 代码，咱们从操作系统内核视角看看常见的四种 IO 模型。其实一次完整的网络读操作分**两阶段**：
1. **阶段一（等待数据就绪）**：数据从网卡通过 DMA 抵达**内核缓冲区**；
2. **阶段二（拷贝数据）**：数据从**内核缓冲区**拷贝到**用户态进程缓冲区**。

| 模型 | 阶段一（等数据） | 阶段二（拷贝数据） | Java / OS 代表 | 特点 |
| --- | --- | --- | --- | --- |
| **同步阻塞 IO（BIO）** | 阻塞等 | 阻塞拷贝 | `InputStream`、传统 `Socket` | 简单，但一连接一线程 |
| **同步非阻塞 IO（裸 NIO）** | 不阻塞，靠轮询返回 | 阻塞拷贝 | `configureBlocking(false)` 死循环 | 用户态不停系统调用轮询，白烧 CPU |
| **IO 多路复用（Multiplexing）** | 阻塞在 `select`/`epoll` 等一批连接 | 阻塞拷贝（就绪后再调 `read`） | JDK `Selector`、**Netty** | 一个线程盯海量连接，高并发首选 |
| **异步 IO（AIO）** | 不阻塞 | **不阻塞**（内核拷完直接回调） | `AsynchronousFileChannel`、Windows `IOCP`、Linux `io_uring` | 理论最异步，但 Linux 早期异步网络实现不成熟，Netty 放弃了 AIO 坚持 `epoll` |

这里顺手破除一个经典面试混淆：
- **阻塞 vs 非阻塞**：看发起调用后，**线程是不是立刻返回**（卡不卡在阶段一）；
- **同步 vs 异步**：看**阶段二（把数据从内核拷到用户空间）是谁干的**——应用线程自己调 `read` 去拷就是同步，内核拷完通知你“拿去用吧”就是异步。

顺便看一眼 Java AIO 的长相（`AsynchronousFileChannel` + `CompletionHandler` 回调接口）：

```java
// AsynchronousFileChannel：异步文件通道；Paths.get() 把字符串转成 Path 对象
AsynchronousFileChannel channel = AsynchronousFileChannel.open(Paths.get("a.txt"));
ByteBuffer buffer = ByteBuffer.allocate(1024);

// read() 调用立刻返回！真正读完后，系统线程池会回调 CompletionHandler 的方法
channel.read(buffer, 0, buffer, new CompletionHandler<Integer, ByteBuffer>() {
    @Override
    public void completed(Integer result, ByteBuffer attachment) {
        // result 是实际读取到的字节数，attachment 是前面传进去的上下文对象（这里就是 buffer）
        attachment.flip();
        System.out.println(StandardCharsets.UTF_8.decode(attachment));
    }

    @Override
    public void failed(Throwable exc, ByteBuffer attachment) {
        // 读取失败时的异常回调
        exc.printStackTrace();
    }
});
```

更深入的 `select` / `poll` / `epoll` 红黑树与就绪链表原理，看 [IO 模型与零拷贝](./nio-io-models.md)。

## 09、零拷贝：不是「一次都不拷」，而是少让 CPU 当搬运工

很多初学者听到「零拷贝（Zero-Copy）」就懵：数据从硬盘飞到网卡，难道凭空瞬移、一次都不拷贝吗？

当然不是！这里的“零”指的是 **CPU 零拷贝（Zero CPU Copy）**——尽量别让宝贵的 CPU 傻乎乎地在**内核态**和**用户态**之间倒腾数据，也尽量减少无意义的**上下文切换**。

先看传统写法（`FileInputStream.read()` + `SocketOutputStream.write()`）有多累：

```text
磁盘 ──(DMA拷贝)──▶ 内核 PageCache（页缓存） ──(CPU拷贝)──▶ 用户态缓冲区 ──(CPU拷贝)──▶ 内核 Socket 缓冲区 ──(DMA拷贝)──▶ 网卡
```

一共 **4 次数据拷贝 + 4 次用户态/内核态上下文切换**！其实应用进程根本没修改过文件内容，纯属把数据从左手倒到右手，再倒回左手。

操作系统和 Java 给了三种优化路子：

| 方案 | 底层原理 | 省掉了什么 | Java 入口 |
| --- | --- | --- | --- |
| **`mmap`（内存映射）** | 让用户空间虚拟地址直接映射内核页缓存的物理页 | 省掉「内核 → 用户」这一次 CPU 拷贝（剩 3 次拷贝） | `FileChannel.map()` → 返回 `MappedByteBuffer` |
| **`sendfile`（真正零拷贝主力）** | 内核直接把页缓存数据送到 Socket 缓冲区（配合支持 Scatter-Gather 的网卡甚至只传描述符） | 彻底绕开用户态，省掉**两次 CPU 拷贝**和两次切换 | **`FileChannel.transferTo()`** |
| **`DirectByteBuffer`（堆外直接内存）** | JVM 直接在堆外分配内存写 Socket | 省掉「JVM 堆内 → 临时堆外」这一次拷贝（因为 GC 会移动堆内对象，OS 系统调用不敢直接拿堆地址） | `ByteBuffer.allocateDirect()` |

看一眼 `FileChannel.transferTo()` 怎么用（配合 `FileInputStream`、`FileOutputStream`）：

```java
try (FileChannel from = new FileInputStream("data.txt").getChannel();
     FileChannel to = new FileOutputStream("copy.txt").getChannel()) {
    from.transferTo(0, from.size(), to); // Linux 底层直接走 sendfile 系统调用
}
```

> **大文件必踩坑**：在 Linux 上单次 `sendfile` 系统调用最多传输大约 **2GB** 数据（`2147479552` 字节）。如果直接把 10GB 大文件丢给一次 `transferTo()`，传完前 2GB 就悄无声息地停了！正确姿势是**循环分块传输**：
> ```java
> long position = 0;
> long size = from.size();
> while (position < size) {
>     position += from.transferTo(position, size - position, to);
> }
> ```

到了 Netty 里，大文件传输直接用 **`FileRegion`**（默认实现 `DefaultFileRegion`，底层同样是 `transferTo`），千万别傻乎乎地把几个 GB 的文件全读进 `ByteBuf` 再往外发。此外，Netty 的 `ByteBuf` 在应用层还提供了逻辑零拷贝（`slice()`、`duplicate()`、`CompositeByteBuf`），详细见 [Netty ByteBuf](./netty-bytebuf.md)。

## 10、顺手补齐：NIO 文件编程三剑客

除了网络编程，NIO（以及 JDK 7 的 NIO.2）还顺手把本地文件操作也升级了一遍，这里一并收编，每个类的职责都给你标清楚。

### 10.1 FileChannel：带位置指针的强力文件通道

```java
// FileChannel.open()：按指定选项打开文件通道
// StandardOpenOption：枚举类，声明打开方式（读、写、创建、追加等）
try (FileChannel channel = FileChannel.open(
        Paths.get("data.txt"), StandardOpenOption.READ, StandardOpenOption.WRITE)) {

    ByteBuffer buffer = ByteBuffer.allocate(1024);
    channel.read(buffer);        // 从当前文件位置读取数据到 buffer
    buffer.flip();
    channel.write(buffer);       // 把 buffer 数据写到当前文件位置
    channel.position(0);         // 手动移动文件读写游标到开头
    long size = channel.size();  // 获取文件总字节数
    channel.force(true);         // 强制把缓冲区数据和元数据刷盘（等价于 fsync）
}
```

用 `FileChannel` 记住三点：它**永远是阻塞模式**，不能注册到 `Selector`；通道间互传数据优先用 `transferTo` / `transferFrom`；`force(true)` 性能开销大但能防断电丢数据（数据库 redo log、RocketMQ CommitLog 就靠它兜底）。

### 10.2 Path、Paths 和 Files

| 类 | 角色与常用方法 |
| --- | --- |
| `Path` | **路径对象接口**，替代老旧的 `File`。支持 `resolve()` 拼路径、`normalize()` 消除 `..` 和 `.`、`relativize()` 算相对路径 |
| `Paths` | 创建 `Path` 的工具工厂类，最常用 `Paths.get("...")` |
| `Files` | 文件操作静态工具类，封装了 `exists()`、`createDirectories()`（递归建目录不报错）、`copy()`、`move()`、`delete()`、`walk()`、`walkFileTree()` |
| `StandardCopyOption` | 拷贝/移动选项枚举，如 `REPLACE_EXISTING`（覆盖已有文件）、`ATOMIC_MOVE`（原子移动） |

```java
Path path = Paths.get("D:\\notes");
Path file = path.resolve("a.txt");       // 拼接路径
Path normalized = file.normalize();      // 规范化（去掉冗余 .. 等）
Path relative = path.relativize(file);   // 计算相对路径

Files.exists(file);
Files.createDirectories(path);           // 递归创建目录，已存在也不报错
Files.copy(src, dst, StandardCopyOption.REPLACE_EXISTING);
Files.move(src, dst, StandardCopyOption.ATOMIC_MOVE);
Files.delete(file);
```

### 10.3 walkFileTree 与 Files.walk：遍历和递归删除目录

Java 的 `Files.delete(dir)` 只能删**空目录**，想递归删整个非空目录树，就得请出 **`Files.walkFileTree(root, FileVisitor)`**。通常咱们直接继承它的默认适配器 **`SimpleFileVisitor<Path>`**，按需重写方法即可：

| 回调方法 | 调用时机 | 返回值类型 |
| --- | --- | --- |
| `preVisitDirectory(dir, attrs)` | **进入**某个目录前（适合在拷贝时先创建目标目录） | `FileVisitResult`（通常返回 `CONTINUE` 继续） |
| `visitFile(file, attrs)` | 访问到某个**普通文件**时（`BasicFileAttributes` 携带文件大小、修改时间等属性） | `FileVisitResult` |
| `visitFileFailed(file, exc)` | 访问某个文件失败时（比如权限不足） | `FileVisitResult` |
| `postVisitDirectory(dir, exc)` | **离开**某个目录后（此时里面子项已全处理完，**最适合删目录**） | `FileVisitResult` |

```java
Path root = Paths.get("D:\\tmp\\to-delete");
Files.walkFileTree(root, new SimpleFileVisitor<Path>() {
    @Override
    public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
        Files.delete(file); // 先把目录里的文件一个个删光
        return FileVisitResult.CONTINUE;
    }

    @Override
    public FileVisitResult postVisitDirectory(Path dir, IOException exc) throws IOException {
        Files.delete(dir);  // 子项全删空了，离开时安全删除空目录
        return FileVisitResult.CONTINUE;
    }
});
```

如果是**递归拷贝多级目录**，用 `Files.walk(source)` 拿一个懒加载的 `Stream<Path>` 写起来更清爽（注意 **`Stream<Path>` 底层持有系统目录句柄，必须放在 `try-with-resources` 里用完即关！**）：

```java
Path source = Paths.get("D:\\from");
Path target = Paths.get("D:\\to");
try (Stream<Path> stream = Files.walk(source)) {
    stream.forEach(src -> {
        try {
            Path dst = target.resolve(source.relativize(src));
            if (Files.isDirectory(src)) {
                Files.createDirectories(dst);
            } else {
                Files.copy(src, dst, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            // Lambda 里不能直接抛受检异常 IOException，包成 UncheckedIOException 抛出
            throw new UncheckedIOException(e);
        }
    });
}
```

回过头看，NIO 的核心骨架其实很清晰：`Channel` 负责通道，`Buffer` 承载数据，`Selector` 负责事件多路复用；消息边界、可写事件队列、boss/worker 线程拆分和零拷贝，都是在这一骨架上为了应对真实并发场景逐步补齐的能力。接下来可以先看 [ByteBuffer 核心方法](./bytebuffer.md) 把指针状态理顺，或者直接看 [阻塞/非阻塞与 Selector 实战](./nio-selector.md) 动手把服务端事件循环调试一遍。

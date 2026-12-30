---
title: 阻塞/非阻塞与 Selector 实战
sidebarTitle: 阻塞/非阻塞与 Selector
---

# 从阻塞到 Selector：把 NIO 服务端一步步跑通

学 NIO 时如果一上来就硬背 `Selector`、`SelectionKey`、`OP_READ` 这些概念，真到写代码时很容易遇到空指针、CPU 空转或者客户端连上了服务端却没反应的情况。

其实 `Selector` 解决的问题很直接：**如何用一个线程同时管理大量连接，既不被单个连接卡死，也不让 CPU 无谓空转**。

这篇按「阻塞模式 → 非阻塞轮询 → List 存连接 → Selector」的顺序一步步推进，看清每一版遇到的问题，就能自然理解下一版为什么要这样改。概念总览见 [NIO 基础与 Selector](./nio-basics.md)，Buffer 指针细节见 [ByteBuffer 核心方法](./bytebuffer.md)。

## 01、阻塞模式：一个不说话的客户端就能把服务器拖死

先把 `Selector` 扔一边，咱们写一个最原始、最朴素的阻塞服务端：

```java
public class BlockingServer {
    public static void main(String[] args) throws IOException {
        ServerSocketChannel ssc = ServerSocketChannel.open();
        ssc.bind(new InetSocketAddress(8080));
        // 注意：默认就是阻塞模式，等价于 ssc.configureBlocking(true)

        ByteBuffer buffer = ByteBuffer.allocate(16);

        System.out.println("等待连接...");
        SocketChannel sc = ssc.accept();       // ① 死等在这里，直到有客户端连上
        System.out.println("连接成功: " + sc);

        System.out.println("等待数据...");
        int n = sc.read(buffer);               // ② 死等在这里，直到客户端发数据或断开
        System.out.println("读到 " + n + " 字节");

        buffer.flip();
        System.out.println(StandardCharsets.UTF_8.decode(buffer));
    }
}
```

### 这一步登场的类
- **`ServerSocketChannel`**：服务端监听通道，蹲在 8080 端口等新连接进来。
- **`InetSocketAddress`**：把 IP 和端口打包成一个地址对象，传给 `bind()`。
- **`SocketChannel`**：代表一条已经建好的 TCP 连接通道，用来和这个客户端收发字节。
- **`ByteBuffer`**：数据中转仓库，`sc.read(buffer)` 把数据写进它里面，读之前得 `flip()`。
- **`StandardCharsets`**：`java.nio.charset` 包的常量类，用 `UTF_8.decode(buffer)` 安全把字节转成字符串。

启动这个程序，断点一跑，现象特别赤裸裸：
1. 服务端先卡死在 ① `ssc.accept()`，线程被操作系统挂起，CPU 几乎不占。
2. 第一个客户端连上 8080，程序放行，打印 `连接成功`，紧接着又卡死在 ② `sc.read(buffer)`。
3. **关键来了**：此时你再开第二个客户端去连 8080，服务端连个屁都不放！因为咱们就这一根主线程，它还傻傻地陷在第一个客户端的 `read()` 里呢，压根回不到 `accept()` 去接客。第二个连接只能在操作系统内核的**全连接队列（accept queue）**里干等着。

顺手观察三个阻塞模式下的真实表现：
- 第一个客户端发数据了，`read()` 返回实际读到的字节数；
- 第一个客户端主动断开连接（发送 TCP `FIN` 包），`read()` 会立刻返回 **`-1`**，而不是永远卡死；
- 如果服务端往外写超大一块数据而对方死活不读，内核发送缓冲区塞满后，`write()` 也会把线程原地卡死。

> **能不能偷懒把阻塞的 `ServerSocketChannel` 直接注册到 `Selector`？** 想都别想！JDK 当场会抛 **`IllegalBlockingModeException`**——`Selector` 只伺候非阻塞的 `Channel`。

## 02、非阻塞模式：线程不卡了，可 CPU 疯狂空转起来了

既然阻塞会卡死线程，咱们把 `ssc.configureBlocking(false)` 打开看看。这一行开关一拨，三个 API 的脾气立刻大变样：

| 方法调用 | 没连接 / 没数据 / 缓冲区满时 | 对端关闭时 | 正常有结果时 |
| --- | --- | --- | --- |
| `ssc.accept()` | **立刻返回 `null`** | — | 返回新的 `SocketChannel` |
| `sc.read(buffer)` | **立刻返回 `0`** | 返回 **`-1`** | 返回实际读到的字节数（`> 0`） |
| `sc.write(buffer)` | **立刻返回 `0`**（或只写进去一半） | 抛 `IOException`（如 Broken pipe） | 返回实际写出的字节数 |

> **新手头号易忘点**：`ssc.accept()` 吐出来的新 `SocketChannel`，**默认依然是阻塞模式！** 一定要对它再单独调一次 `sc.configureBlocking(false)`。

咱们先写一版最直觉的非阻塞循环：

```java
public class NonBlockingServer {
    public static void main(String[] args) throws IOException {
        ServerSocketChannel ssc = ServerSocketChannel.open();
        ssc.bind(new InetSocketAddress(8080));
        ssc.configureBlocking(false);          // 监听通道设非阻塞

        ByteBuffer buffer = ByteBuffer.allocate(16);

        while (true) {
            SocketChannel sc = ssc.accept();   // 没连接直接返回 null，绝不阻塞
            if (sc != null) {
                sc.configureBlocking(false);   // 新连接也必须设非阻塞！
                System.out.println("connected: " + sc);
                int n = sc.read(buffer);       // 没数据直接返回 0
                System.out.println("n = " + n);
            }
        }
    }
}
```

跑起来一调试，尴尬现场立刻出现：
- **CPU 疯狂空转**：哪怕一个客户端都没有，`while (true)` 也在每秒狂转几千万圈，疯狂调用 `accept()` 拿回来一堆 `null`，单核 CPU 直接拉满 100%。
- **连接转头就丢了**：这个 `sc` 出了 `if` 大括号就成了局部变量垃圾，它过一会儿再发数据，你根本找不着它！

于是大家自然想到了「**List 版服务器**」——用 `List<SocketChannel> channels = new ArrayList<>()` 把所有连进来的客户端全攒着：

```java
public class ListNonBlockingServer {
    public static void main(String[] args) throws IOException {
        ByteBuffer buffer = ByteBuffer.allocate(16);
        ServerSocketChannel ssc = ServerSocketChannel.open();
        ssc.configureBlocking(false);
        ssc.bind(new InetSocketAddress(8080));

        List<SocketChannel> channels = new ArrayList<>(); // 攒着所有活着的连接

        while (true) {
            SocketChannel sc = ssc.accept();
            if (sc != null) {
                sc.configureBlocking(false);
                channels.add(sc);
                System.out.println("connected: " + sc);
            }
            Iterator<SocketChannel> it = channels.iterator();
            while (it.hasNext()) {
                SocketChannel channel = it.next();
                int read = channel.read(buffer);
                if (read == -1) {
                    it.remove();               // 断开的连接必须移出列表再关闭
                    channel.close();
                } else if (read > 0) {
                    buffer.flip();
                    System.out.println("received: " + StandardCharsets.UTF_8.decode(buffer));
                    buffer.clear();
                }
            }
        }
    }
}
```

这一版确实能同时收好几个客户端的消息了，但在生产里依然是灾难：
1. 没人说话的时候，`while (true)` 还是在疯狂空转烧 CPU；
2. 哪怕 10000 个连接里只有 1 个发了消息，每一轮你也得挨个调 10000 次 `read()` 系统调用（**用户态 → 内核态切换 10000 次**），9999 次全白忙活返回 `0`；
3. 如果某次 `read == -1` 你忘了把 `channel` 从 List 移走就 `close()`，下一轮再调 `read()` 直接收获一个 **`ClosedChannelException`** 把整个服务端干崩。

所以结论呼之欲出：**非阻塞解决了「线程不被单个连接卡死」，但没解决「谁来告诉我哪个连接真有事」**。这就该请出今天的正主——**`Selector`**！

## 03、Selector 登场：注册、四大事件与 SelectionKey

**`Selector`（多路复用器）**在 Linux 上底层封装的是 `epoll`（JDK 8 默认实现 `sun.nio.ch.EPollSelectorImpl`）。你可以把它当成一个坐镇监控室的大爷：你把所有通道都登记在他那儿，告诉他你关心什么事件；然后你就在 `selector.select()` 这里踏踏实实睡觉，**只要操作系统检测到至少有一个连接真的就绪了，大爷才把你摇醒，递给你一张“待办清单” `selectedKeys()`**。

```text
               ┌── ServerSocketChannel（只关注 OP_ACCEPT）
Selector ──────┼── SocketChannel #1（关注 OP_READ）
（1 个线程）    ├── SocketChannel #2（关注 OP_READ）
               └── SocketChannel #3（关注 OP_READ，写不完时临时加上 OP_WRITE）
                      │
                 selector.select()  ← 底层走 epoll_wait，没事件时线程真挂起，0 CPU 占用
                      │
                 有事件就绪 → selector.selectedKeys() 拿到就绪清单 → 逐个处理
```

### 注册与 `SelectionKey` 登记卡

```java
Selector selector = Selector.open(); // 创建多路复用器

// 建立 Selector ↔ Channel 的绑定关系，返回凭证 SelectionKey
SelectionKey sscKey = ssc.register(selector, 0, null);
System.out.println("sscKey: " + sscKey);   // sun.nio.ch.SelectionKeyImpl@...
System.out.println(sscKey.channel());      // 绑定的通道（这里就是 ssc）
System.out.println(sscKey.selector());     // 绑定的 Selector
System.out.println(sscKey.interestOps());  // 0（暂时什么事件都不关心）

// 再单独打开要关注的事件（等价于 ssc.register(selector, SelectionKey.OP_ACCEPT)）
sscKey.interestOps(SelectionKey.OP_ACCEPT);
```

`SelectionKey` 是连接 **`Selector` 和 `Channel` 的身份证/登记卡**，里面装着 4 样东西：属于哪个 `Selector`、对应哪个 `Channel`、关心什么事件（`interestOps`）、顺手挂在上面的附件（`attachment`）。

它支持的事件常量就 4 个（全是 2 的幂次位掩码，方便用 `|` 合并、`& ~` 取消）：

| 事件常量 | 十进制/二进制 | 什么时候触发 | 谁能注册它 |
| --- | --- | --- | --- |
| `SelectionKey.OP_ACCEPT` | `16`（`10000`） | 服务端有新 TCP 连接可接收 | **`ServerSocketChannel`** |
| `SelectionKey.OP_CONNECT` | `8`（`01000`） | 客户端异步发起的 `connect()` 建连完成 | **客户端 `SocketChannel`** |
| `SelectionKey.OP_READ` | `1`（`00001`） | 接收缓冲区有数据可读，**或者对端关闭（`FIN`）** | `SocketChannel` |
| `SelectionKey.OP_WRITE` | `4`（`00100`） | 发送缓冲区还有空位，可以写数据 | `SocketChannel` |

> **踩坑预警**：如果你不小心给 `ServerSocketChannel` 注册了 `OP_CONNECT` 或 `OP_READ`，启动直接抛 **`IllegalArgumentException`**！因为监听通道的 `validOps()` 只有 `OP_ACCEPT(16)`，它根本不能读写数据。

顺手把 **`SelectionKey`** 的常用方法过一遍，混个脸熟：

| 方法 | 作用 |
| --- | --- |
| `channel()` | 取出这个 key 对应的通道（`ServerSocketChannel` 或 `SocketChannel`） |
| `selector()` | 取出这个 key 所在的 `Selector` |
| `interestOps()` / `interestOps(int)` | 查看 / 修改当前关注的事件集合 |
| `readyOps()` | 获取本轮刚刚就绪的事件位掩码 |
| `attachment()` / `attach(Object)` | 读取 / 更新挂在这个连接上的附件（比如专属 `ByteBuffer` 或 `Session`） |
| `isAcceptable()` / `isReadable()` / `isWritable()` / `isConnectable()` | 语义化判断某类事件本轮是否就绪 |
| `isValid()` | 该 key 是否仍然有效（调了 `cancel()` 或通道关闭后会变成 `false`） |
| `cancel()` | 申请注销这个 key（**真正从 Selector 摘除发生在下一次 `select()`**） |

> **别犯傻**：只调 `register()` 不在循环里调 `select()`，那 `Selector` 压根没干活，你跑的还是盲轮询。

## 04、处理 accept：新连接是怎么安全进来的

```java
if (key.isAcceptable()) {
    // 一定要先判断 isAcceptable() 再强转成 ServerSocketChannel！
    ServerSocketChannel server = (ServerSocketChannel) key.channel();
    SocketChannel sc = server.accept(); // 非阻塞模式下可能返回 null
    if (sc != null) {
        sc.configureBlocking(false);    // 新连接默认是阻塞的，必须改！
        sc.register(selector, SelectionKey.OP_READ, ByteBuffer.allocate(16));
        System.out.println("connected: " + sc);
    }
}
```

这里有三个很容易忽略的细节：
1. **不要提前强转 `key.channel()`**：一旦同一个 `Selector` 上同时挂了 `ServerSocketChannel` 和一堆 `SocketChannel`，在 `if (key.isAcceptable())` 之前强转直接收获 **`ClassCastException`**。
2. **高并发突发连接可以 `while` 循环 `accept()`**：如果全连接队列（backlog）里瞬间积压了 50 个待接收连接，`while ((sc = server.accept()) != null)` 一口气全接进来，比等 50 轮 `select()` 更痛快。
3. **重申一遍**：虽然叫事件驱动，但干活的还是当前这一个 `Selector` 线程——**千万别在这里写查库、调 RPC 这类阻塞操作**，不然整台服务的延迟全完蛋。

## 05、cancel：取消注册 ≠ 关闭连接

很多同学看到 `key.cancel()` 以为连接这就断干净了，其实大错特错：

```java
key.cancel();                      // 只是把 key 放进 Selector 的 cancelledKeys 待取消集合
System.out.println(key.isValid()); // 立刻变为 false
// 注意：底层 Socket TCP 连接还好好地连着呢！文件描述符也没释放！
```

记住两条：
1. **想彻底断开连接，必须双管齐下**：`key.cancel(); key.channel().close();`。只 `cancel()` 不 `close()`，连接句柄一直泄漏，迟早 `Too many open files`。
2. **区分「临时不想收某类事件」和「彻底不要这个连接了」**：如果只是暂不接收 `OP_ACCEPT`，应该用位运算修改关注集合：`key.interestOps(key.interestOps() & ~SelectionKey.OP_ACCEPT)`；彻底作废连接才调 `key.cancel()`。
3. **已经 `cancel()` 的 key 如果还被你继续读写或改 `interestOps`**，JDK 会无情抛出 **`CancelledKeyException`**。所以遍历时先来一句 `if (!key.isValid()) continue;` 最踏实。

## 06、处理 read：三种返回值别傻傻分不清

```java
if (key.isReadable()) {
    SocketChannel sc = (SocketChannel) key.channel();
    ByteBuffer buffer = (ByteBuffer) key.attachment();

    int n = sc.read(buffer);
    if (n == -1) {
        // 对端发来了 TCP FIN（正常关闭连接）——必须 cancel + close！
        key.cancel();
        sc.close();
        System.out.println("client closed: " + sc);
    } else if (n > 0) {
        // 真的读到了数据：先 flip() 切读，处理完再 clear()/compact()
        buffer.flip();
        System.out.println("received: " + StandardCharsets.UTF_8.decode(buffer));
        buffer.clear();
    }
    // n == 0：本轮暂时没数据，完全正常，什么都别干！
}
```

- **`n > 0`**：正常读到字节，`flip()` 后解析。
- **`n == 0`**：非阻塞下的常态，**千万别当成连接断开给关了**。
- **`n == -1`**：对端已关闭连接！如果你忘了 `cancel() + close()`，在 Linux `epoll` 的水平触发（LT）模式下，这个通道的可读事件会**永远处于就绪状态**，`select()` 每毫秒疯狂返回，CPU 直接飙到 100% 且文件句柄泄漏！

（如果客户端直接拔网线或进程被 `kill -9`，服务端会收到 `IOException: Connection reset by peer`，所以真实代码里 `sc.read(buffer)` 外面通常还要包一层 `try-catch (IOException)`，在 `catch` 里一样做 `key.cancel(); sc.close();`。）

## 07、用完的 key 为什么必须 `iter.remove()`？

底层 `Selector` 内部维护着三个关键集合：
- `keys`：所有已注册的通道集合；
- `selectedKeys`：本轮就绪的待处理集合；
- `cancelledKeys`：待注销集合。

**`Selector` 每次 `select()` 只负责往 `selectedKeys` 里添加就绪的 key，但永远不会主动清理。**

如果把 `iter.remove()` 注释掉，连一个客户端、依次发 `hello` 和 `world`、最后断开，控制台会打印出下面的现象：

```text
508ms  select 返回 selectedKeys=1 → accept 拿到 client
1021ms 客户端发 hello，select 返回 selectedKeys=2
       → 旧的 accept key 又被拉出来鞭尸一次：accept -> null
       → 新的 read key 处理：read -> 5
2028ms 客户端再发 world，select 返回 selectedKeys=2
       → accept -> null 又来一次 + read -> 5
3541ms 客户端断开，select 返回 selectedKeys=2
       → accept -> null 又来一次 + read -> -1
```

看明白没？第一次 `accept` 用完的 `ServerSocketChannel` key 一直赖在 `selectedKeys` 里没走，后面每次发生任何其他事件，它都被拉出来陪跑一遍——没判空就 `NullPointerException`，有日志/统计副作用就莫名其妙重复执行！

所以铁律就一条：**`iter.remove()` 必须紧跟在 `iter.next()` 后面、任何业务逻辑之前！** 而且**千万别用增强 `for` 循环或者遍历时直接调 `selectedKeys().clear()`**，不然当场喜提 **`ConcurrentModificationException`**。

> **顺手厘清 `remove()` 和 `cancel()`**：
> - `iter.remove()` 只是把 key **从本轮待办清单里划掉**，通道本身还是好好注册在 `Selector` 上的（下轮有新数据还会再进来）；
> - `key.cancel()` 是**申请永久注销注册关系**（但不会自动把它从当前 `selectedKeys` 移除，所以 `remove()` 照样得做！）。

想亲眼验证自己有没有漏写 `remove()`，就在循环里加一句日志：
```java
System.out.println("handling key: " + key + ", selectedKeys size=" + selector.selectedKeys().size());
```
正常情况下处理完 `size` 会回落；如果 `size` 只涨不跌，那肯定是漏了 `iter.remove()`。

## 08、拼装上线：完整的最小可运行 Selector 服务端模板

```java
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.*;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;

public class SelectorServer {
    public static void main(String[] args) throws IOException {
        Selector selector = Selector.open();

        ServerSocketChannel ssc = ServerSocketChannel.open();
        ssc.bind(new InetSocketAddress(8080));
        ssc.configureBlocking(false);
        ssc.register(selector, SelectionKey.OP_ACCEPT);

        System.out.println("server started on 8080");

        while (true) {
            selector.select(); // 阻塞直到有事件就绪（也可传超时毫秒数 select(timeout)）
            Iterator<SelectionKey> iter = selector.selectedKeys().iterator();
            while (iter.hasNext()) {
                SelectionKey key = iter.next();
                iter.remove(); // ① 拿到立刻从待办清单划掉

                if (!key.isValid()) {
                    continue;
                }

                if (key.isAcceptable()) {
                    ServerSocketChannel server = (ServerSocketChannel) key.channel();
                    SocketChannel sc = server.accept();
                    if (sc != null) {
                        sc.configureBlocking(false);
                        sc.register(selector, SelectionKey.OP_READ, ByteBuffer.allocate(16));
                        System.out.println("connected: " + sc);
                    }
                } else if (key.isReadable()) {
                    SocketChannel sc = (SocketChannel) key.channel();
                    ByteBuffer buffer = (ByteBuffer) key.attachment();
                    try {
                        int n = sc.read(buffer);
                        if (n == -1) {
                            System.out.println("client closed: " + sc);
                            key.cancel();
                            sc.close();
                        } else if (n > 0) {
                            buffer.flip();
                            System.out.println("received: " + StandardCharsets.UTF_8.decode(buffer));
                            buffer.clear();
                        }
                    } catch (IOException e) {
                        // 客户端强制断开（RST），同样必须注销并关闭
                        key.cancel();
                        sc.close();
                    }
                }
            }
        }
    }
}
```

### 排查套路速查（以后踩坑直接对照）
- **程序完全没反应、卡死**：用 `jstack` 或断点看线程栈是停在 `accept`、`read` 还是 `select`。
- **怀疑事件没进来**：在 `select()` 下一行打印返回值和 `selectedKeys().size()`。
- **CPU 飙到 100% 空转**：十有八九逃不过这三个元凶——① `OP_WRITE` 队列空了没取消；② `iter.remove()` 忘了调；③ `read() == -1` 没做 `cancel() + close()`。

不过呢，上面这版只算「能跑的短小消息演示」：它直接 `clear()`，既没处理 TCP 黏包/半包，也没处理 `write()` 写不完。下一篇 [消息边界与可写事件](./nio-boundary.md)，咱们就把它打磨成能真正扛住复杂报文的完全体！

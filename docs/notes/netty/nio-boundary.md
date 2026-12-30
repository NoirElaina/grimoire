---
title: 消息边界与可写事件
sidebarTitle: 消息边界与可写事件
---

# 消息边界与可写事件：把一条消息完整地读进来、写出去

上一篇 [阻塞/非阻塞与 Selector 实战](./nio-selector.md) 已经把连接接收、基础读取和断开清理跑通了，但离处理真实业务报文还差两个核心环节：
1. **读方向**：`sc.read(buffer)` 读到的是没有天然边界的字节流，如何正确切出完整消息，处理黏包、半包以及单条消息超过缓冲区容量时的扩容？
2. **写方向**：非阻塞 `sc.write(buffer)` 不保证一次把数据写完，发送缓冲区满时剩余的字节怎么暂存并续传？

这篇按「消息边界 → 长度字段拆包循环 → 半包扩容 → Session 会话对象 → Buffer 容量估算 → 待写队列 + `OP_WRITE` 状态机」的顺序，把这两个问题彻底理清。

## 01、消息边界：TCP 给的是自来水，不是一块块砖头

很多刚写 NIO 的兄弟都会不自觉地掉进一个思维陷阱：「客户端调了一次 `write()`，服务端就肯定能 `read()` 到同样的一条消息。」

想得美！在现实网络里，假设你给 Buffer 分了 16 字节，结果现场往往长这样：

| 客户端发送行为 | 服务端可能 `read()` 到的画面 | 专业术语 |
| --- | --- | --- |
| 发 1 条 20 字节的消息 | 第一次只收到 16 字节，剩下 4 字节下次才到 | **半包**（拆包） |
| 连发 2 条 8 字节的消息 | 一次 `read()` 全涌进来，首尾紧挨共 16 字节 | **黏包**（粘包） |
| 发 1 条 6 字节 + 1 条 6 字节 + 1 条 8 字节 | 一次收到 16 字节：两整条 + 第三条的前半截 | **黏包 + 半包混合** |

**底层为什么会这样？**
因为 **TCP 是面向字节流的协议**，操作系统内核里的发送缓冲区、MSS 分片、Nagle 算法、接收滑动窗口，都会随缘合并或切分你送下去的字节。TCP 只保证字节**按顺序、不丢不重**地流到对方手里，压根不替你维护什么「业务消息边界」。

既然底层不管，那只能应用层自己定规矩切分，常见三种方案：

| 方案 | 协议约定 | 适合场景 | 槽点 |
| --- | --- | --- | --- |
| **固定长度** | 每条消息死规定 N 字节，不够补 0 | 简单定长硬件指令 | 浪费带宽、不灵活 |
| **分隔符** | 用 `\n`、`\r\n` 等特殊字节划界 | 文本协议（Redis inline、行聊天） | 正文里如果出现分隔符就撞车了，得转义 |
| **长度字段（TLV 变体）** | 协议头先写明正文长度：`[length][body]` | **二进制协议工业界主流** | 需要自己写状态机处理半包和扩容 |

这一篇咱们选最通用的长度字段协议：

```text
+------------------+-------------------------------+
| length (4 字节)   | body (length 字节，UTF-8)       |
+------------------+-------------------------------+
    大端序 int，精确标明后面 body 的字节数
```

## 02、按长度字段拆包：解析循环怎么写才不丢数据

一次可读事件可能带进来 0 条、1 条、多条完整消息，尾巴上还可能吊着半条。所以解析逻辑**必须包在 `while` 循环里**，配合 **`mark()` / `reset()` / `compact()`** 三板斧：

```java
buffer.flip();                                     // ① 写模式 → 读模式
while (true) {
    if (buffer.remaining() < 4) {
        break;                                     // 连 4 字节长度头都没凑齐，先歇着等下次
    }
    buffer.mark();                                 // ② 在长度头起点插个书签！
    int len = buffer.getInt();                     // 消费 4 字节大端 int，拿到 body 长度
    if (len < 0 || len > MAX_FRAME) {              // 防御恶意超大长度导致 OOM
        closeConnection(key, channel);
        return;
    }
    if (buffer.remaining() < len) {                // ③ body 字节不够（典型半包）
        buffer.reset();                            // 指针退回刚才插旗的长度头起点！
        break;                                     // 跳出循环，交给外面的 compact() 留着
    }
    byte[] body = new byte[len];
    buffer.get(body);                              // 正式消费整条正文
    System.out.println(new String(body, StandardCharsets.UTF_8));
    // 注意：这里绝不能 break！因为后面可能还黏着第 2 条、第 3 条消息
}
buffer.compact();                                  // ④ 把没消费完的半包挪到开头，切回写模式
```

> **为什么一定要先 `mark()` 再 `getInt()`、不够就 `reset()`？**
> 假设一条消息总长 9 字节（4 字节头 + 5 字节体），第一轮只到了 6 字节。你 `getInt()` 已经把 `position` 往前推了 4 格，如果发现 `remaining() == 2 < 5` 后直接 `break` 而忘了 `reset()`，那 `compact()` 就会把这 4 字节长度头当成已消费扔掉——**整条连接后面的所有协议解析全部错位崩盘！**

### 拿纸笔推演三种最典型的场景

假设 `buffer` 总容量为 `16` 字节：

1. **情况 A（刚好整条）**：收到 `len=5` + `"hello"`（共 9 字节）
   - `read` 后：`pos=9, lim=16`
   - `flip` 后：`pos=0, lim=9`
   - `getInt()`：`len=5, pos=4, remaining=5`
   - `get(body)`：`pos=9, remaining=0`
   - 下轮 `remaining() < 4` 跳出 → `compact()`：`pos=0, lim=16`（干净切回写模式）。
2. **情况 B（典型半包）**：只到了 4 字节头（值=5）+ `"he"`（共 6 字节）
   - `read` 后：`pos=6, lim=16`
   - `flip` 后：`pos=0, lim=6`
   - `mark()` 记在 `0` → `getInt()` 读出 `5`，此时 `pos=4, remaining=2 < 5` → **`reset()` 回退到 `pos=0`** → `break`
   - `compact()`：把这 6 字节原封不动留在开头，**`pos=6, lim=16`**
   - 下次 `read()` 进来，新到的 `"llo"` 直接从 `pos=6` 追加进去，凑满 9 字节，完美解析出 `"hello"`！
3. **情况 C（两条黏包）**：一次收到 `"hello"`（9 字节）+ `"hi"`（6 字节），共 15 字节
   - `flip` 后：`pos=0, lim=15`
   - 第 1 轮读出 `"hello"`，剩 `remaining=6`
   - 第 2 轮 `remaining >= 4`，读出 `"hi"`，剩 `remaining=0`
   - 第 3 轮 `remaining < 4` → `break` → `compact()` 归零。

### 客户端配套打包代码

```java
static ByteBuffer frame(String text) {
    byte[] body = text.getBytes(StandardCharsets.UTF_8);
    ByteBuffer buffer = ByteBuffer.allocate(4 + body.length);
    buffer.putInt(body.length);     // 先写 4 字节大端长度头
    buffer.put(body);               // 再写正文
    buffer.flip();                  // 切读模式，直接丢给 channel.write()
    return buffer;
}
```

## 03、超长消息比 Buffer 还大：不扩容直接陷入死局

前面那套逻辑有个非常隐蔽的死穴：假如 `buffer.capacity()` 是 `16`，客户端突然发来一条 `len=20`（总长 `24` 字节）的大消息，会发生什么？

```text
第 1 次 read：读满 16 字节（4 头 + 12 body），buffer 已满
flip + 解析：getInt() 得到 len=20，remaining=12 < 20 → reset() 回退到 0 → break
compact()：  16 字节原地不动！此时 position = 16, limit = 16, capacity = 16
第 2 次 read：available space = limit - position = 0 → channel.read() 永远返回 0！
结局：       剩下的 8 字节永远读不进来，这条连接就此彻底假死！
```

要破这个局，必须判断 **「整个 `capacity` 到底装不装得下 `4 + len`」**（注意判断的是 `capacity()`，不是 `remaining()`！），装不下就立刻扩容：

```java
if (buffer.remaining() < len) {
    buffer.reset();                                // 先退回长度头起点
    if (buffer.capacity() < 4 + len) {             // 不是没到齐，是房子太小装不下！
        int need = 4 + len;
        ByteBuffer bigger = ByteBuffer.allocate(
                Math.max(need, buffer.capacity() * 2)); // 至少装得下，通常按 2 倍扩
        bigger.put(buffer);                        // 把已读到的半包（头 + 部分体）拷进新房子
        session.readBuffer = bigger;               // 替换会话里的引用（新 buffer 保持写模式）
        return;                                    // 本轮结束，回 select() 等剩下字节进来
    }
    break;                                         // 房子够大，只是快递没送完，正常 compact
}
```

> **安全底线**：在 `new byte[len]` 或扩容 `allocate(need)` 之前，**必须校验 `MAX_FRAME` 上限**（比如 1MB 或 4MB）。否则黑客随便给你发 4 个字节 `0x7F FF FF FF`（约 2GB），服务端当场就被自己给 `OutOfMemoryError` 了。

## 04、为什么需要 Session 会话对象？

每个连接都有自己独立的半包缓存 `readBuffer` 和待写队列 `writeQueue`，绝对不能共享全局变量。最清爽的做法是封装一个 **`Session`** 类，在 `accept()` 注册时作为附件挂在 `SelectionKey` 上：

```java
class Session {
    // 平时保持写模式，专门接收 channel.read() 追加进来的字节
    ByteBuffer readBuffer = ByteBuffer.allocate(16);
    // 待写队列（使用 ArrayDeque 实现 Deque 双端队列），里面放的都是读模式的 ByteBuffer
    final Deque<ByteBuffer> writeQueue = new ArrayDeque<>();
}
```

用 `Session` 还有个暗爽的好处：**扩容时直接 `session.readBuffer = bigger` 就行，不用再调 `key.attach()`**（因为 `key.attachment()` 指向的 `Session` 对象本身没换）。如果当初你直接把 `ByteBuffer` 裸挂在 `attachment` 上，扩容完忘了 `key.attach(bigger)`，下次 `read()` 还在往老的小 buffer 里写，直接白忙活。

### 顺便聊聊：读 Buffer 初始容量定多大合适？

- `allocate(16)` 纯属为了教学方便触发半包和扩容；
- **别拍脑袋给每个连接分 1MB**：1 万个连接就是 **10GB** 内存，直接撑爆；
- **推荐策略：「初始小容量 + 按需翻倍扩容 + `MAX_FRAME` 硬上限」**。比如 IM 聊天场景初始 256B ~ 1KB，普通 RPC 初始 1KB ~ 4KB，文件分块按 8KB ~ 64KB；
- 区分清楚：这里的 `readBuffer` 是**应用层 JVM 缓冲区**，而 `SO_RCVBUF` 是**操作系统内核 TCP 接收缓冲区**，两码事。

（到了 Netty 里，Netty 用 **`AdaptiveRecvByteBufAllocator`** 自动按实际读取流量动态放大/缩小接收缓冲区，再加上池化复用，把这个问题解决得更优雅。）

## 05、写不完怎么办？队列 + `OP_WRITE` 完整状态机

非阻塞模式下，`channel.write(buffer)` 的返回值是**「本次真正塞进内核发送缓冲区的字节数」**：
- 返回 `remaining()`：一次发完；
- 返回 `0 < n < remaining()`：发送缓冲区快满了，只塞进去一半；
- 返回 `0`：发送缓冲区彻底爆满，一个字节没塞进去，`buffer.position()` 纹丝不动；
- 抛 `IOException`：连接坏了（如 Broken pipe），`cancel() + close()`。

面对写不完，千万别干这三件蠢事：① 不看返回值直接 `clear()`（丢数据）；② `while (buf.hasRemaining()) write()` 死循环（直接卡死或烧满整个 `Selector` 线程）；③ 直接丢弃剩下字节（协议错乱）。

**标准解法就是「待写队列 + 写不完才挂 `OP_WRITE` + 写完立刻摘 `OP_WRITE`」**：

```text
业务要发数据
  └─ 把读模式的 ByteBuffer 加入 session.writeQueue
       └─ 立刻尝试 flushWriteQueue() 趁热写
            ├─ 全部写完 → 队列空了 → 必须取消关注 OP_WRITE（& ~OP_WRITE）
            └─ 没写完（buf.hasRemaining() == true）→ 加上 OP_WRITE（| OP_WRITE）→ 直接 return 等内核通知
                                                                │
Selector 触发 key.isWritable() ───────▶ 再次调 flushWriteQueue() ──┘
```

```java
/** 尝试把待写队列的数据尽量往外发；发不完就挂上 OP_WRITE 并立刻返回 */
private static void flushWriteQueue(Session session, SelectionKey key, SocketChannel channel)
        throws IOException {
    Deque<ByteBuffer> queue = session.writeQueue;
    while (!queue.isEmpty()) {
        ByteBuffer buf = queue.peek();              // 先看队头，别急着出队！保证严格先进先出
        channel.write(buf);                         // 可能写 0、部分或全部
        if (buf.hasRemaining()) {                   // 发送缓冲区满了，没写完
            key.interestOps(key.interestOps() | SelectionKey.OP_WRITE);
            return;                                 // 立刻退出，绝不死循环！
        }
        queue.poll();                               // 队头彻底写完了，安心出队
    }
    // 【保命一行】队列空了必须精准清除 OP_WRITE 位，保留 OP_READ！
    key.interestOps(key.interestOps() & ~SelectionKey.OP_WRITE);
}

/** 业务发送入口：入队并先趁热尝试写一次 */
private static void send(Session session, SelectionKey key, SocketChannel channel,
                         ByteBuffer data) throws IOException {
    session.writeQueue.add(data);
    flushWriteQueue(session, key, channel);
}
```

### 事件循环里容易忽略的四个细节
1. **`isReadable()` 和 `isWritable()` 要用两个独立的 `if`**：同一个连接在同一轮可能同时可读也可写，写成 `else if` 会漏掉可写事件。
2. **清除 `OP_WRITE` 必须用位运算 `key.interestOps() & ~SelectionKey.OP_WRITE`**：直接传 `0` 会把 `OP_READ` 一并清掉，连接之后就收不到任何数据。
3. **队列为空后必须立刻取消 `OP_WRITE`**：正常情况下内核发送缓冲区大多有剩余空间，只要保持关注 `OP_WRITE`，`select()` 每一轮都会立刻返回，导致 CPU 100% 空转。
4. **关闭连接时顺手清空 `writeQueue`**：释放未发出的 Buffer 引用，避免内存滞留。

## 06、最小整合骨架与验证实验清单

```java
if (!key.isValid()) continue;

if (key.isAcceptable()) {
    ServerSocketChannel server = (ServerSocketChannel) key.channel();
    SocketChannel client = server.accept();
    if (client != null) {
        client.configureBlocking(false);
        client.register(selector, SelectionKey.OP_READ, new Session());
    }
} else {
    Session session = (Session) key.attachment();
    SocketChannel channel = (SocketChannel) key.channel();

    if (key.isReadable()) {
        int n = channel.read(session.readBuffer);
        if (n == -1) {
            key.cancel();
            channel.close();
            session.writeQueue.clear();
            continue;
        }
        if (n > 0) {
            parse(session, key, channel); // flip → 循环拆包 → 扩容或 compact
        }
    }
    if (key.isWritable() && key.isValid()) {
        flushWriteQueue(session, key, channel);
    }
}
```

自己练手时，强烈建议亲手造一遍这 5 个现场现象——**见过一次 `OP_WRITE` 没取消把 CPU 拉满的惨状，这辈子都不会再忘**：

| 验证场景 | 怎么复现 | 预期观察 |
| --- | --- | --- |
| **半包** | 客户端把 `[len][body]` 分两次 `write`，中间 `sleep` | 第 1 次 `compact()` 后 `pos` 停在半包长度，第 2 次到齐完整解析 |
| **黏包** | 客户端一次拼好 2~3 条消息发送 | 一次 `OP_READ` 里 `while` 循环一口气拆出多条 |
| **超长扩容** | `readBuffer` 设为 16B，发一条 100B 消息 | 打印扩容日志 `16 → 32 → 64 → 128`，消息完整无损 |
| **写不完续传** | 服务端一口气灌 10MB 数据，客户端慢读 | 首次 `write()` 未写完 → 挂 `OP_WRITE` → 分批续写 → 写完摘除 |
| **`OP_WRITE` 泄漏** | 故意注释掉 `& ~SelectionKey.OP_WRITE` | 队列空后 `select()` 瞬间疯狂返回、CPU 飙满 |

补齐拆包循环、扩容和待写队列后，单线程 Selector 服务端在协议处理上已经完整了，但它仍然只用到了一个 CPU 核心。下一篇 [多线程优化与概念剖析](./nio-multithread.md) 会把它拆分成 boss / worker 多线程模型，并分析跨线程注册 Selector 时为什么会出现收不到数据的现象。

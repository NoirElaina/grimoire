---
title: Netty 进阶：黏包半包、协议编解码与聊天室
sidebarTitle: Netty 进阶
---

# Netty 进阶：黏包半包、协议编解码与聊天室

熟悉了 [Netty 入门](./netty-basics.md) 和 [Netty ByteBuf](./netty-bytebuf.md) 里的核心组件后，接下来要面对的是真实网络服务里绕不开的三个工程问题：
1. 如何从没有边界的 TCP 字节流中准确切出完整消息（黏包半包与帧解码器）？
2. 如何设计一套可扩展、易校验的通信协议（Redis / HTTP / 自定义二进制协议）？
3. 如何组织多用户长连接业务并及时清理失效的半开连接（聊天室模型与空闲心跳检测）？

## 01、黏包和半包：为什么我发了两条，你却收到一坨？

先看一个让无数新手抓耳挠腮的经典现场：

```text
客户端连续调两次 write：发送 "hello,world" 和 "你好"
服务端可能收到的画面：
  ① "hello,world你好"   —— 黏包：两条粘在一起，一次读了出来
  ② "hello,wo"          —— 半包：只读到一半，剩下的得等下一次 OP_READ
```

### 底层真相：TCP 滑动窗口与 Nagle 算法
很多人以为是 Netty 的 Bug——**真不是！** 锅得由 **TCP 字节流模型** 来背：
- **发送方滑动窗口**：发送方维护着一个窗口，大小由接收方通告的接收窗口（`rwnd`）和拥塞窗口（`cwnd`）共同决定。窗口内的数据会按 **MSS（最大报文段长度，通常约 1460 字节）** 切分成多个 TCP 段连续发出去。所以你一次 `write` 大数据，内核就会把它**切碎（半包）**。
- **Nagle 算法**：为了减少小包在网路上浪费头部开销，TCP 默认会先攒着小包，等前面的 ACK 回来或者攒够一个 MSS 再合并发出——这就特别容易导致**黏包**。
- **接收方缓冲区**：接收端内核只负责把收到的字节按序排进接收缓冲区，**根本不记录「第几个字节到第几个字节是一条应用消息」**。应用调 `read()` 只是从水管里接一瓢水出来。

所以结论非常干脆：**想划分消息边界，只能在应用层协议上做文章！**

### 四种帧切分方案与 Netty 四大解码器

| 方案 | Netty 对应解码器 | 适合场景 | 代价与限制 |
| --- | --- | --- | --- |
| **短连接** | 无需解码器（写完直接 `close`） | 超低频、一次性请求 | 每次都要三次握手/四次挥手，无法服务端主动推送 |
| **定长消息** | **`FixedLengthFrameDecoder(N)`** | 长度绝对固定的指令协议 | 浪费带宽，扩展性差 |
| **行 / 分隔符** | **`LineBasedFrameDecoder(max)`**<br>**`DelimiterBasedFrameDecoder(max, delimiter)`** | 文本协议（Redis inline、行聊天） | 正文里不能出现分隔符（否则要转义） |
| **长度字段（主流）** | **`LengthFieldBasedFrameDecoder(...)`** | **二进制协议标准答案** | 需提前约定协议头长度字段 |

```java
// 1) 短连接：服务端写完响应立刻挂上关闭监听
ctx.writeAndFlush(msg).addListener(ChannelFutureListener.CLOSE);

// 2) 定长解码器：每 10 字节切一刀
ch.pipeline().addLast(new FixedLengthFrameDecoder(10));

// 3) 行解码器：按 \n 或 \r\n 切分并自动剥掉换行符（超 1024 字节还没换行抛 TooLongFrameException）
ch.pipeline().addLast(new LineBasedFrameDecoder(1024));

// 4) 自定义分隔符解码器
ByteBuf delimiter = Unpooled.copiedBuffer("\r\n".getBytes(StandardCharsets.UTF_8));
ch.pipeline().addLast(new DelimiterBasedFrameDecoder(1024, delimiter));

// 5) LTC 长度字段解码器：协议为 [len:4][body]，切完顺手剥掉前 4 字节长度头，只留 body
ch.pipeline().addLast(new LengthFieldBasedFrameDecoder(1024, 0, 4, 0, 4));
```

> **黄金位置纪律**：帧解码器**必须放在 Pipeline 最前面**，后面的业务 Handler 才能稳稳拿到完整帧。

### 彻底吃透 `LengthFieldBasedFrameDecoder` 的 5 个构造参数（LTC 解码器）

```java
new LengthFieldBasedFrameDecoder(
    maxFrameLength,      // 允许的最大帧总长（超过直接抛 TooLongFrameException 防恶意大包 OOM）
    lengthFieldOffset,   // 长度字段距离帧开头的字节偏移量
    lengthFieldLength,   // 长度字段本身占几个字节（常见 2 或 4）
    lengthAdjustment,    // 修正值：帧尾还有多少「长度值没算进去」的字节（可正可负）
    initialBytesToStrip  // 切完后，从帧开头顺手剥掉多少字节再往后传
);
```

脑海里死记这两行公式，算任何协议都不会错：
```text
lengthFieldEndOffset = lengthFieldOffset + lengthFieldLength
整帧总长 frameLength = lengthFieldEndOffset + lengthAdjustment + 长度字段读出来的值
```

常见协议对照表（假设 `maxFrameLength = 1024`）：

| 协议格式（假设 `len` 表示 `body` 长度） | `offset` | `lengthFieldLength` | `adjustment` | `strip` | 下游收到的内容 |
| --- | --- | --- | --- | --- | --- |
| `[len:4][body]` | `0` | `4` | `0` | `4` | 纯 `body` |
| `[len:4][body]`（想保留头） | `0` | `4` | `0` | `0` | `len + body` |
| `[len:4][type:1][body]` | `0` | `4` | **`1`** | **`5`** | 纯 `body`（跳过 `len+type`） |
| `[magic:2][ver:1][len:4][body]` | **`3`** | `4` | `0` | `0` | 完整帧（含魔数和版本） |

> 算完参数别急着上线，先拿 **`EmbeddedChannel`** 喂「半包 + 黏包 + 超长包」测一遍最踏实！

## 02、协议设计：从 Redis、HTTP 到自定义二进制协议

### 2.1 Redis 协议（RESP）长啥样
```text
+OK\r\n                       简单字符串
-ERR unknown command\r\n      错误信息
:1000\r\n                     整数
$5\r\nhello\r\n               批量字符串（$ 后面是字节长度）
*3\r\n$3\r\nset\r\n$1\r\nk\r\n$1\r\nv\r\n   数组（3 个元素）
```
Netty 官方提供了 `netty-codec-redis`（`RedisDecoder`、`RedisEncoder`、`RedisArrayAggregator`），适合练手理解文本/长度混合协议；生产连 Redis 直接用 **Lettuce / Redisson**。

### 2.2 HTTP 协议（`HttpServerCodec` + `HttpObjectAggregator`）
```java
ch.pipeline().addLast(new HttpServerCodec());                 // = HttpRequestDecoder + HttpResponseEncoder
ch.pipeline().addLast(new HttpObjectAggregator(1024 * 1024)); // 把分段 HttpRequest + HttpContent 聚合成完整对象！
ch.pipeline().addLast(new SimpleChannelInboundHandler<FullHttpRequest>() {
    @Override
    protected void channelRead0(ChannelHandlerContext ctx, FullHttpRequest req) {
        System.out.println(req.method() + " " + req.uri());

        ByteBuf content = Unpooled.copiedBuffer("hello, http", StandardCharsets.UTF_8);
        FullHttpResponse response = new DefaultFullHttpResponse(
                HttpVersion.HTTP_1_1, HttpResponseStatus.OK, content);
        response.headers().set(HttpHeaderNames.CONTENT_TYPE, "text/plain; charset=utf-8");
        HttpUtil.setContentLength(response, content.readableBytes());
        ctx.writeAndFlush(response);
    }
});
```
这里登场的类作用一目了然：
- **`HttpServerCodec`**：组合编解码器，把入站字节解成 HTTP 对象，把出站 HTTP 响应编成字节。
- **`HttpObjectAggregator`**：如果不加它，一个带 body 的 POST 请求会被拆成 `HttpRequest` + N 个 `HttpContent` + `LastHttpContent`；加上它就能一次性拿到 **`FullHttpRequest`**。
- **`DefaultFullHttpResponse` / `HttpVersion` / `HttpResponseStatus` / `HttpHeaderNames` / `HttpUtil`**：构造标准 HTTP/1.1 响应、设置状态码、`Content-Type` 与 `Content-Length`。

### 2.3 自定义二进制协议：给自己设计一张标准“快递单”

做 RPC 或 IM 内部通信时，最经典、最可扩展的协议头长这样（共 **15 字节定长头**）：

```text
+--------+--------+--------+--------+--------+--------+--------------+
|  魔数   |  版本   | 序列化  | 指令类型 | 请求序号 |  长度   |    消息体     |
| 4 字节  | 1 字节  | 1 字节  | 1 字节  | 4 字节  | 4 字节  |    N 字节     |
+--------+--------+--------+--------+--------+--------+--------------+
  0        4        5        6        7        11       15
```

| 字段 | 字节数 | 设计目的 |
| --- | --- | --- |
| **魔数（magic）** | 4 | 协议暗号（比如 `0xCAFEBABE`），遇到乱连的非法客户端直接踢掉 |
| **版本（version）** | 1 | 方便未来协议平滑升级兼容 |
| **序列化算法（serializerType）** | 1 | `0=Java`、`1=JSON`、`2=Protobuf`，解码时按此字节动态选反序列化器 |
| **指令类型（messageType）** | 1 | 登录、单聊、群聊、心跳……映射成具体的 `Message` 子类 |
| **请求序号（sequenceId）** | 4 | 异步通信/RPC 必备！让回来的响应能精准找到当初发出去的请求 |
| **长度（length）** | 4 | 消息体字节数，解决半包/黏包 |

用 **`ByteToMessageCodec<Message>`**（把编码和解码写在一个类里）实现：

```java
@ChannelHandler.Sharable // 无状态才允许共享！
public class MessageCodec extends ByteToMessageCodec<Message> {

    @Override
    protected void encode(ChannelHandlerContext ctx, Message msg, ByteBuf out) {
        out.writeInt(0xCAFEBABE);                // 魔数（4B）
        out.writeByte((byte) 1);                 // 版本（1B）
        out.writeByte(serializer.getType());     // 序列化算法（1B）
        out.writeByte(msg.getMessageType());     // 指令类型（1B）
        out.writeInt(msg.getSequenceId());       // 请求序号（4B）
        byte[] body = serializer.serialize(msg); // 序列化消息体
        out.writeInt(body.length);               // 正文长度（4B）
        out.writeBytes(body);                    // 正文内容
    }

    @Override
    protected void decode(ChannelHandlerContext ctx, ByteBuf in, List<Object> out) throws Exception {
        if (in.readableBytes() < 15) {           // 帧头 4+1+1+1+4+4 = 15 字节，不够就是半包！
            return;
        }
        in.markReaderIndex();                    // 先插个读指针书签
        int magic = in.readInt();
        if (magic != 0xCAFEBABE) {               // 暗号不对，立刻断开
            in.resetReaderIndex();
            ctx.close();
            return;
        }
        byte version = in.readByte();
        byte serializerType = in.readByte();
        byte messageType = in.readByte();
        int sequenceId = in.readInt();
        int length = in.readInt();
        if (in.readableBytes() < length) {       // 正文没凑齐（半包）→ 回退读指针等下次！
            in.resetReaderIndex();
            return;
        }
        byte[] body = new byte[length];
        in.readBytes(body);
        Message message = serializerFactory.get(serializerType)
                .deserialize(body, messageType);
        message.setSequenceId(sequenceId);
        out.add(message);                        // 解码成功，交给下游业务 Handler
    }
}
```

> **提示**：如果你在 `MessageCodec` 前面已经挂了 `LengthFieldBasedFrameDecoder(maxFrameLength, 11, 4, 0, 0)`，那么传进来的就是已经切好的完整帧，解码器就不用自己管半包了！

## 03、编解码基类怎么选、`EmbeddedChannel` 单测与 `@Sharable`

### 3.1 常见编解码基类全家福
| 基类 | 方向 | 适用场景 |
| --- | --- | --- |
| `MessageToByteEncoder<T>` | 出站 | 把 Java 业务对象编码成 **`ByteBuf`** |
| `ByteToMessageDecoder` | 入站 | 把 **`ByteBuf`** 解码成 Java 业务对象（自带半包累加器 `cumulation`） |
| `ByteToMessageCodec<T>` | 双向 | 同时包含编码和解码（**注意：Netty 源码要求它不能加 `@Sharable` 时会抛错，需用 `MessageToMessageCodec<ByteBuf, Message>` 替代共享！**） |
| `MessageToMessageEncoder<I>` / `MessageToMessageDecoder<I>` | 单向 | 在两个 Java 对象之间转换（或配合帧解码器使用） |

### 3.2 不起端口秒测编解码器（`EmbeddedChannel`）
```java
EmbeddedChannel outChannel = new EmbeddedChannel(new MessageCodec());
outChannel.writeOutbound(new LoginRequestMessage("zhangsan", "123"));
ByteBuf encoded = outChannel.readOutbound();

// 还可以故意把 encoded 切成两半，分别 writeInbound 测试半包回退逻辑！
EmbeddedChannel inChannel = new EmbeddedChannel(new MessageCodec());
inChannel.writeInbound(encoded);
LoginRequestMessage decoded = inChannel.readInbound();
```

### 3.3 `@Sharable` 共享 Handler 的生死线
- 给 Handler 加上 **`@ChannelHandler.Sharable`** 后，就可以只 `new` 一次，塞进成千上万条连接的 Pipeline 里复用。
- **前提条件：绝对无状态！** 不能有任何跟单条连接绑定的成员变量（如当前用户名、半包缓冲等），否则多条连接瞬间串台。
- 没加 `@Sharable` 却把同一个实例 `addLast` 到第 2 条连接，Netty 当场抛异常警告。

## 04、聊天室实战：把长连接业务串成一台机器

设计一套基于 `Message` 接口的消息体系（`LoginRequestMessage` / `LoginResponseMessage`、`ChatRequestMessage` / `ChatResponseMessage`、`GroupCreateRequestMessage`、`GroupChatRequestMessage`、`GroupQuitRequestMessage`、`GroupMembersRequestMessage` / `GroupMembersResponseMessage`、`PingMessage` / `PongMessage`）。

### 4.1 按消息类型拆分的 Pipeline 编排
```java
ch.pipeline().addLast(new MessageCodec());
ch.pipeline().addLast(new LoginRequestMessageHandler());       // SimpleChannelInboundHandler<LoginRequestMessage>
ch.pipeline().addLast(new ChatRequestMessageHandler());
ch.pipeline().addLast(new GroupCreateRequestMessageHandler());
ch.pipeline().addLast(new GroupChatRequestMessageHandler());
ch.pipeline().addLast(new GroupQuitRequestMessageHandler());
ch.pipeline().addLast(new GroupMembersRequestMessageHandler());
```
利用 **`SimpleChannelInboundHandler<T>`** 的类型自动过滤机制，不匹配的消息自动 `fireChannelRead` 往下透传，每个业务 Handler 各司其职，清爽无比！

### 4.2 会话管理与跨线程通信核心代码
- **在线用户表**：必须用 **`ConcurrentHashMap<String, Channel>`**（因为用户 A 的 `worker-1` 和用户 B 的 `worker-2` 会并发读写它！）。
- **单聊转发**：
```java
Channel target = userChannelMap.get(msg.getTo());
if (target != null && target.isActive()) {
    // 跨 EventLoop 线程安全！Netty 内部自动把写任务投递给 target 所属的 worker 线程
    target.writeAndFlush(new ChatResponseMessage(true, msg.getFrom(), msg.getContent()));
} else {
    ctx.writeAndFlush(new ChatResponseMessage(false, "对方不在线或已下线"));
}
```
> **安全提醒**：`from` 发送人必须由服务端从当前连接的 **`AttributeKey` / `Session`** 里取，绝不能轻信客户端传上来的字段，防冒充！

- **建群与群发（`ChannelGroup`）**：
```java
// DefaultChannelGroup 是 Netty 专门管理一组 Channel 的容器，连接关闭时会自动把失效连接踢出去！
ChannelGroup group = new DefaultChannelGroup(GlobalEventExecutor.INSTANCE);
for (String member : msg.getMembers()) {
    Channel ch = userChannelMap.get(member);
    if (ch != null) group.add(ch);
}
groupMap.put(msg.getGroupName(), group);

// 群发一句搞定
group.writeAndFlush(new GroupChatResponseMessage(msg.getFrom(), msg.getContent()));
```
- **断线清理（`channelInactive`）**：连接一断开，立刻把用户从 `userChannelMap` 和群组里清理干净，防内存泄漏。

## 05、空闲检测与心跳：干掉悄无声息的「半开连接」

现实网络里隔着 NAT、防火墙和负载均衡。一条长连接如果好几分钟没流量，中间设备可能会**悄悄把连接映射表删掉**，而客户端和服务端双方都蒙在鼓里（俗称**半开连接**）。

标准解决方案：**`IdleStateHandler`**（空闲检测处理器）+ **`PingMessage` / `PongMessage` 心跳包**！

```java
// 服务端：10 秒读不到任何数据，触发 IdleState.READER_IDLE 事件
ch.pipeline().addLast(new IdleStateHandler(10, 0, 0, TimeUnit.SECONDS));

public class IdleHandler extends ChannelInboundHandlerAdapter {
    @Override
    public void userEventTriggered(ChannelHandlerContext ctx, Object evt) throws Exception {
        if (evt instanceof IdleStateEvent event) {
            if (event.state() == IdleState.READER_IDLE) {
                System.out.println("读空闲超时，关闭半开连接: " + ctx.channel());
                ctx.close();
            }
        } else {
            super.userEventTriggered(ctx, evt);
        }
    }
}
```

客户端心跳保活（既可以用 `scheduleAtFixedRate`，也可以加 `new IdleStateHandler(0, 3, 0, TimeUnit.SECONDS)` 监听 `WRITER_IDLE`）：
```java
public class HeartbeatHandler extends ChannelInboundHandlerAdapter {
    @Override
    public void channelActive(ChannelHandlerContext ctx) {
        ctx.executor().scheduleAtFixedRate(() -> {
            ctx.writeAndFlush(new PingMessage());
        }, 3, 3, TimeUnit.SECONDS);
        ctx.fireChannelActive();
    }
}
```

> **参数黄金比例**：心跳间隔要**明显小于**中间设备的空闲超时时间（常见 60s），且服务端的读空闲阈值最好比客户端心跳间隔**大 2~3 倍**（比如客户端每 **3 秒**发一次心跳，服务端设 **10 秒**读空闲），避免偶发网络抖动误杀正常连接。

把帧解码器、自定义协议、会话管理和心跳检测串起来，一个长连接服务的主干就已经成形了。最后一部分 [优化、RPC 与源码要点](./netty-optimize.md) 会讨论序列化扩展、常见 `ChannelOption` 参数调优、手写迷你 RPC 以及 Netty 核心启动和事件循环源码。

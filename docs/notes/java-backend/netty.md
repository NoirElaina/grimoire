---
title: Netty 使用笔记
sidebarTitle: Netty
---

# Netty 使用笔记

平时写 Spring Boot Web 应用，Tomcat 已经帮你把底层的 Socket 监听、HTTP 协议拆包和线程池调度全包圆了；但一旦要自己做 IM 长连接网关、游戏服务器、物联网设备接入或者自定义 RPC 框架，HTTP 的请求-响应短连接模型就显得力不从心，这时候通常就会直接上 Netty。这篇笔记从 Java 后端工程实战的角度梳理 Netty 在服务端与客户端里的核心骨架与高频踩坑点，如果想继续往下深挖 Reactor 源码、内存池 Jemalloc 算法和零拷贝细节，可以直接配合 [Netty 专题笔记](/notes/netty/) 一起读。

## Reactor 线程模型与 4.1 / 4.2 写法演进

Netty 高并发的根基是**主从 Reactor 多线程模型**：`BossGroup`（通常只需 1 个线程）专职监听服务端 `ServerSocketChannel` 的 `OP_ACCEPT` 事件，把建立好的新连接注册给 `WorkerGroup`（默认 `CPU 核数 * 2`）；每个客户端 `Channel` 一旦绑定到某个 `EventLoop`，它整个生命周期内的所有 I/O 读写、事件回调和定时任务都由这**同一个单线程**串行执行，彻底消除了连接级别的锁竞争。

在代码写法上，Netty 4.1 与 4.2 有一个明显的 API 演进：

```java
// Netty 4.1 经典写法
EventLoopGroup bossGroup = new NioEventLoopGroup(1);
EventLoopGroup workerGroup = new NioEventLoopGroup();

// Netty 4.2 推荐写法：将线程组与底层 I/O 多路复用实现（NIO / Epoll / IoUring）解耦
EventLoopGroup bossGroup = new MultiThreadIoEventLoopGroup(1, NioIoHandler.newFactory());
EventLoopGroup workerGroup = new MultiThreadIoEventLoopGroup(NioIoHandler.newFactory());
```

无论 4.1 还是 4.2，服务端都要守住 Netty 里的**第一铁律：绝对不要在 `EventLoop` I/O 线程里执行阻塞操作**。一个 `Worker` 线程往往同时托管着几千条 TCP 连接，如果你在 `channelRead0` 里直接查 MySQL、调同步 HTTP 接口或做耗时加解密，这一条连接的阻塞会瞬间让绑定在同一个 `EventLoop` 上的其他几千条连接全部假死。正确做法是把耗时业务卸载到独立的 `bizExecutor`（或 Pipeline 绑定的 `DefaultEventExecutorGroup`）里异步执行，处理完后通过 `ctx.executor().execute(() -> ctx.writeAndFlush(resp))` 切回原 I/O 线程写回数据。

## `ServerBootstrap` 装配与 `ChannelPipeline` 编排

启动 Netty 服务端时，`ServerBootstrap` 上有两组极易写混的参数方法：`.option(...)` 作用在负责建连的 **Boss `ServerSocketChannel`** 上（如 `ChannelOption.SO_BACKLOG` 控制全连接队列大小），而 `.childOption(...)` 作用在每条已建立的 **Worker 客户端 `SocketChannel`** 上（如 `TCP_NODELAY` 关闭 Nagle 算法降低小包延迟、`SO_KEEPALIVE` 开启底层探活、`WRITE_BUFFER_WATER_MARK` 控制写水位）。

每条新连接建立后，`ChannelInitializer` 会为它组装一条双向链表形式的 `ChannelPipeline`。入站事件（`ChannelInboundHandler`）从 Head 向 Tail 流动，出站事件（`ChannelOutboundHandler`）从 Tail 向 Head 逆向流动：

<NoteFlow :steps="[
  { title: '空闲检测', tag: 'IdleStateHandler', desc: '监控读/写/全空闲时长，超时触发 IdleStateEvent 交由下游心跳处理器摘除僵尸连接。' },
  { title: '定长帧拆包', tag: 'LengthFieldBasedFrameDecoder', desc: '按协议头里的长度字段解决 TCP 粘包与半包，把完整一帧 ByteBuf 交给后续解码器。' },
  { title: '协议编解码', tag: 'FrameDecoder / FrameEncoder', desc: '校验魔数与版本号，将二进制载荷反序列化为 Protobuf 对象；出站时反向封帧。' },
  { title: '业务分发', tag: 'BizHandler (@Sharable)', desc: '无状态处理器提取命令字并投递给业务线程池，绝不阻塞当前 EventLoop。' }
]" />

关于 `@ChannelHandler.Sharable` 有一个硬规则：**只有完全无状态（不持有连接级成员变量）的 Handler 才能贴 `@Sharable` 并在所有连接间复用单例**；像 `LengthFieldBasedFrameDecoder`、`IdleStateHandler` 这类内部维护了半包累积缓冲区或连接计时器的有状态 Handler，必须在 `initChannel` 里为每条连接 `new` 一个独立实例，否则多连接字节流混在一起会直接引发灾难性的解码错乱。

## 自定义二进制协议帧与防粘包拆包

TCP 是面向字节流的协议，底层并不认识“消息边界”，一次 `read` 可能收到半个包，也可能一次收到三个粘在一起的包。在 IM 网关或私有 RPC 里，最稳妥的做法是设计带魔数和长度字段的二进制帧协议，载荷部分使用 [Protobuf](./protobuf.md)：

<NoteTree :nodes="[
  {
    name: '自定义二进制帧结构（Header 9 Bytes + Body N Bytes）',
    tag: '定长头 + 变长体',
    note: '配合 LengthFieldBasedFrameDecoder 精确切分每一帧',
    children: [
      { name: 'Magic（2 Bytes）', tag: 'offset=0', note: '固定魔数 0xCAFE，第一时间拒掉扫描器或非法 HTTP 探测流量' },
      { name: 'Version（1 Byte）', tag: 'offset=2', note: '协议版本号，支持未来平滑升级帧格式' },
      { name: 'Serializer（1 Byte）', tag: 'offset=3', note: '序列化算法标识（如 1=Protobuf，2=JSON）' },
      { name: 'CmdType（1 Byte）', tag: 'offset=4', note: '指令类型（心跳、鉴权、单聊、群聊、ACK），方便网关层免反序列化路由' },
      { name: 'BodyLength（4 Bytes）', tag: 'offset=5', note: '无符号/正整型记录后续 Protobuf Body 的精确字节长度' },
      { name: 'Body（N Bytes）', tag: 'offset=9', note: '实际 Protobuf 序列化后的二进制载荷' }
    ]
  }
]" />

对应这套 9 字节头部，`LengthFieldBasedFrameDecoder` 的构造参数含义非常直观，但任何一个偏移量算错都会导致解码卡死：

```java
// maxFrameLength: 单帧最大允许 1 MiB，防止恶意客户端伪造超大长度撑爆内存
// lengthFieldOffset: 长度字段从第 5 字节开始（跳过 Magic 2 + Version 1 + Serializer 1 + CmdType 1）
// lengthFieldLength: 长度字段本身占 4 字节
// lengthAdjustment: 长度字段之后紧跟的就是 Body，无需偏移修正，填 0
// initialBytesToStrip: 保留完整头部供后续 FrameDecoder 校验 Magic 和 CmdType，填 0
pipeline.addLast(new LengthFieldBasedFrameDecoder(1024 * 1024, 5, 4, 0, 0));
```

出站编码器则继承 `MessageToByteEncoder<Packet>`，在 `encode(ChannelHandlerContext ctx, Packet msg, ByteBuf out)` 中按同样顺序依次写入魔数、版本、序列化类型、指令类型、载荷长度和字节数组即可，Netty 会在写完后自动释放底层 `out` 缓冲区。

## `ByteBuf` 内存管理、引用计数与零拷贝

Netty 放弃了 JDK 原生难用的 `ByteBuffer`（每次读写切换都要手动 `flip()`），改用双指针（`readerIndex` 与 `writerIndex`）的 `ByteBuf`，并在内存分配上默认采用 **池化堆外内存（`PooledDirectByteBuf`）**——既避免了频繁向操作系统申请/回收 Direct Memory 的开销，又省去了发送 Socket 数据时从 JVM 堆拷贝到堆外缓冲区的额外一步。

但堆外内存不受 JVM GC 实时兜底，Netty 为此引入了**引用计数（`ReferenceCounted`）**机制：

- 谁是最后一个消费 `ByteBuf` 的人，谁就必须负责调用 `ReferenceCountUtil.release(buf)`（让引用计数减到 0 归还内存池）；如果把 `ByteBuf` 异步交给了别的线程或转发给多条连接，必须提前调用 `buf.retain()` 增加计数，否则 I/O 线程释放后业务线程读到的就是已被回收的脏内存（`IllegalReferenceCountException`）。
- 继承 **`SimpleChannelInboundHandler<T>`** 时，框架会在 `channelRead0` 返回后自动帮你 `release` 一次入站消息；而继承 **`ChannelInboundHandlerAdapter`** 时框架**不会自动释放**，如果你拦截消费了消息且不再 `ctx.fireChannelRead(msg)` 往下传，就必须手动 `release`。
- 开发和测试环境务必在 JVM 参数里加上 **`-Dio.netty.leakDetection.level=paranoid`**（生产用默认的 `simple`），只要有任何一条路径漏了释放，日志就会直接打印出分配该 `ByteBuf` 的完整调用栈。

在零拷贝方面，Netty 提供了三个高频工具：`CompositeByteBuf` 把协议头和协议体逻辑拼接成统一视图而不发生内存拷贝；`buf.slice()` / `duplicate()` 切分子视图共享底层数组（注意配合 `retain()`）；传输本地静态大文件时通过 `DefaultFileRegion` 直接调用操作系统 `sendfile` 系统调用，数据不经用户态直接从内核 Page Cache 发往网卡。

## 心跳保活、客户端重连、背压与异常兜底

长连接在生产环境跑得稳不稳，全看四个防御性细节：

1. **读写空闲检测与心跳**：在 Pipeline 最前端加入 `new IdleStateHandler(60, 0, 0, TimeUnit.SECONDS)`，然后在自定义 Handler 里重写 `userEventTriggered(ChannelHandlerContext ctx, Object evt)`。一旦收到 `IdleStateEvent.READER_IDLE_STATE_EVENT`，说明客户端超过 60 秒既没发业务消息也没发心跳，服务端直接 `ctx.close()` 回收句柄，防止半开连接耗尽文件描述符（FD）。
2. **客户端指数退避重连**：客户端基于 `Bootstrap` 建连失败或在 `channelInactive` 感知断线时，绝不要写死循环立刻重连（会把刚重启的服务端瞬间打垮），而是通过 `ctx.executor().schedule(...)` 按指数退避（例如 1s -> 2s -> 4s -> 8s，封顶 30s）叠加随机抖动（Jitter）定时重连。
3. **严禁在 `EventLoop` 里调用 `future.sync()`**：很多人在 Handler 里写 `ctx.writeAndFlush(msg).sync()`，这会直接触发 `BlockingOperationException` 死锁——当前线程就是负责完成写入回调的 `EventLoop` 线程，自己等自己永远等不到结果！所有等待都应改为注册 `ChannelFutureListener` 异步回调。
4. **写水位背压与异常关闭**：面对弱网慢客户端，必须在 `childOption` 里配置 `WriteBufferWaterMark`（例如低水位 32KB、高水位 64KB）。推送前检查 `ctx.channel().isWritable()`，若返回 `false` 说明写缓冲区已满，应立刻暂停推送、丢弃非关键实时消息或触发降级，并监听 `channelWritabilityChanged` 在水位恢复后继续发送。同时在 Pipeline 尾部实现 `exceptionCaught`，记录日志并关闭处于不可恢复异常状态的 `Channel`。

如果业务本身只是常规的 RESTful 接口或标准内部 RPC，直接用 Spring MVC、[OpenFeign](./openfeign.md) 或 [gRPC](./grpc.md) 开发效率高得多；只有当你真正需要掌控自定义二进制协议、海量长连接状态机或极致低延迟推送时，直接上 Netty 才物有所值。

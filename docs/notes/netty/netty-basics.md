---
title: Netty 入门：EventLoop、ChannelFuture 与 Pipeline
sidebarTitle: Netty 入门
---

# Netty 入门：EventLoop、ChannelFuture 与 Pipeline

写过前面几篇的原生 NIO 服务端之后，应该都能体会到它的繁琐：`configureBlocking(false)` 漏写一次就会抛异常、`iter.remove()` 忘调就会重复处理、半包要自己维护 `mark/reset/compact`、超长消息要手动扩容、写不完要自己挂 `OP_WRITE` 队列、boss 和 worker 跨线程注册还得手写任务队列配 `wakeup()`。

Netty 并没有发明新的操作系统网络模型，它的价值在于：**把 NIO 的多路复用事件循环、主从 Reactor 线程模型、异步结果通知、Pipeline 责任链和内存池化封装成了一组职责清晰的组件**，让你写网络服务时不再反复处理这些易错的样板代码。

这篇按「核心模型与纪律 → Hello Server / Client → 启动线程流转 → EventLoop → Channel / ChannelFuture → Future / Promise → Pipeline → EmbeddedChannel 单测」的顺序，把 Netty 的核心组件和涉及的类逐一讲清。

（`ByteBuf` 干货太密，咱们单独放在下一篇 [Netty ByteBuf](./netty-bytebuf.md) 里深挖。）

## 01、先把 Netty 的核心心智模型立起来

动手敲代码前，花 2 分钟把下面这 5 个角色在脑子里对上号，后面你看任何 Netty 代码都不会懵：

| 生活中的比喻 | Netty 核心类 / 接口 | 它到底干嘛的 |
| --- | --- | --- |
| **数据的管道** | **`Channel`** | 代表一条网络连接（`NioServerSocketChannel`、`NioSocketChannel`、`EmbeddedChannel`）。所有数据进出和生命周期回调都围绕它 |
| **流水线上流动的原料** | **`msg`（`Object`）** | 刚从网线进来时是 **`ByteBuf`**（原始字节）；经过 `StringDecoder` 变成 `String`；经过 `HttpServerCodec` 变成 `HttpRequest`；经过自定义解码器变成业务 `Message`；发出去时再逆向编码回 `ByteBuf` |
| **流水线上的每一道工序** | **`ChannelHandler`** | 每道工序只关心自己负责的事件（重写对应方法）。分为 **Inbound（入站，收数据）** 和 **Outbound（出站，发数据）** 两大阵营 |
| **整条加工流水线** | **`ChannelPipeline`** | 内部是**双向链表**，把一堆 `ChannelHandler` 串起来，负责按正确方向传播事件 |
| **站在流水线旁干活的工人** | **`EventLoop`** | **1 条线程死绑 1 个 `Selector` + 任务队列**。一个工人可以同时照看很多条 `Channel`，而且一旦接管某条 `Channel` 就**终身负责到底**！ |

### 先刻在脑子里的 5 条 Netty 铁律
1. **`EventLoop` 线程绝对不能阻塞**：查库、调 HTTP、`Thread.sleep()`、`future.sync()` 全算阻塞！它一卡住，它名下几百几千条连接全得陪葬。耗时操作丢给独立的业务线程池（`DefaultEventExecutorGroup`）。
2. **`Handler` 默认每条连接独享一份**：`ChannelInitializer.initChannel()` 在每条新连接进来时都会跑一遍，里面 `new` 出来的 Handler 是这条连接专属的。只有确认**完全无状态、线程安全**的 Handler 才能抽出来共享，且必须加上 **`@Sharable`** 注解。
3. **异步是常态**：`bind()`、`connect()`、`writeAndFlush()`、`close()` 统统异步返回 **`ChannelFuture`**。除了 `main` 或测试线程，**千万别调 `sync()` 死等**，一律用 `addListener(...)` 挂回调。
4. **`ByteBuf` 是有借有还的**：它实现了引用计数（`ReferenceCounted`）。入站消息谁最后消费谁 `release()`（用 **`SimpleChannelInboundHandler`** 可以自动帮你释放）；出站消息交给 `writeAndFlush()` 后，Netty 写完会自动释放，**别自己手贱再 release 一遍，也别发完再改内容**。
5. **`Pipeline` 有严格方向**：入站 **head → tail 正序**；出站 **tail → head 逆序**。特别是 `ctx.writeAndFlush(msg)` 会从**当前节点往 head 方向找**出站编码器！

> 依赖说明：引入 `io.netty:netty-all` 即可（也可按需引 `netty-buffer`、`netty-codec`、`netty-transport`）。本文基于 **JDK 8 + Netty 4.1.x**。

## 02、第一个 Netty 程序：Hello Server 和 Hello Client

```java
public class HelloServer {
    public static void main(String[] args) throws InterruptedException {
        ChannelFuture future = new ServerBootstrap()
                // ① 配置主从 Reactor 线程组：boss（1 个线程接连接），worker（2 个线程管读写）
                .group(new NioEventLoopGroup(1), new NioEventLoopGroup(2))
                // ② 指定服务端监听通道类型（底层对应 JDK 的 ServerSocketChannel）
                .channel(NioServerSocketChannel.class)
                // ③ 给每一条新连进来的客户端 Channel 初始化它的 Pipeline 流水线
                .childHandler(new ChannelInitializer<SocketChannel>() {
                    @Override
                    protected void initChannel(SocketChannel ch) {
                        ch.pipeline().addLast(new LoggingHandler(LogLevel.DEBUG));
                        ch.pipeline().addLast(new ChannelInboundHandlerAdapter() {
                            @Override
                            public void channelRead(ChannelHandlerContext ctx, Object msg) {
                                ByteBuf buf = (ByteBuf) msg;
                                System.out.println(Thread.currentThread().getName()
                                        + " 收到: " + buf.toString(StandardCharsets.UTF_8));
                                // 【注意】继承 ChannelInboundHandlerAdapter 且不再往下传，必须手动释放！
                                ReferenceCountUtil.release(msg);
                            }
                        });
                    }
                })
                .bind(8080) // 异步绑定 8080 端口
                .sync();    // main 线程同步等待绑定完成

        // 阻塞 main 线程，直到服务端通道被关闭（防止程序刚启完就跑结束）
        future.channel().closeFuture().sync();
    }
}
```

### Hello Server 里登场的每一个类
| 类 / 接口 | 所在作用与职责 |
| --- | --- |
| **`ServerBootstrap`** | **服务端启动器**（门面/构建器），把线程组、通道类型、TCP 参数、初始化器统统串起来一键启动 |
| **`NioEventLoopGroup`** | **EventLoop 线程组**。不传参数时默认线程数是 **`2 × CPU 核数`**。这里传两个组：第一个是 **boss**（只管 `OP_ACCEPT`，1 个够用），第二个是 **worker**（管读写 IO） |
| **`NioServerSocketChannel`** | Netty 对 JDK `ServerSocketChannel` 的封装，负责监听端口、接收新连接 |
| **`ChannelInitializer<SocketChannel>`** | 特殊的入站初始化 Handler。它只在连接注册完成时**执行一次 `initChannel()`**，帮你把真正的业务 Handler 装进 Pipeline，装完就**把自己从 Pipeline 里悄悄摘掉**！ |
| **`SocketChannel`（Netty）** | `io.netty.channel.socket.SocketChannel`，Netty 对客户端连接的抽象接口（注意导包别导成 `java.nio.channels.SocketChannel`） |
| **`LoggingHandler` / `LogLevel`** | Netty 内置的调试日志 Handler，能把连接、读写、字节十六进制内容打印得清清楚楚 |
| **`ChannelInboundHandlerAdapter`** | 入站 Handler 的默认适配器，里面所有方法默认直接往后传（`ctx.fireXxx()`）。**不会自动释放 `msg`！** |
| **`ChannelHandlerContext`** | Handler 的**上下文节点**（链表节点），保存了当前 Handler、前后节点指针、所属 `Channel` 和 `EventLoop` |
| **`ReferenceCountUtil`** | 引用计数工具类，`ReferenceCountUtil.release(msg)` 会安全地判断 `msg instanceof ReferenceCounted` 再减 1 释放 |
| **`ChannelFuture`** | 异步操作结果占位符（`bind`、`connect`、`writeAndFlush`、`close` 都返回它） |

> **小细节**：`.option(...)` 配置的是 **服务端 `NioServerSocketChannel`** 本身的参数（比如 `SO_BACKLOG`）；`.childOption(...)` 配置的才是 **每个已连进来的客户端 `SocketChannel`** 的参数（比如 `TCP_NODELAY`、`SO_KEEPALIVE`）。别配反了！

再来看客户端 **`HelloClient`**：

```java
public class HelloClient {
    public static void main(String[] args) throws InterruptedException {
        NioEventLoopGroup group = new NioEventLoopGroup();
        ChannelFuture connectFuture = new Bootstrap()
                .group(group)
                .channel(NioSocketChannel.class) // 客户端通道类型
                .handler(new ChannelInitializer<SocketChannel>() {
                    @Override
                    protected void initChannel(SocketChannel ch) {
                        // 出站编码器：自动把 String 转成 ByteBuf 再发给 Socket
                        ch.pipeline().addLast(new StringEncoder());
                    }
                })
                .connect("127.0.0.1", 8080); // 异步发起 TCP 三次握手！

        // 写法 1：同步等待（仅限 main 或测试线程使用）
        Channel channel = connectFuture.sync().channel();
        channel.writeAndFlush("hello world").sync();
        channel.close();
        group.shutdownGracefully(); // 【别忘了】关闭线程组，否则非守护线程会让 JVM 一直不退出！

        /*
        // 写法 2：异步监听回调（生产推荐！二选一即可）
        connectFuture.addListener((ChannelFutureListener) future -> {
            if (future.isSuccess()) {
                future.channel().writeAndFlush("hello world");
            } else {
                future.cause().printStackTrace();
            }
        });
        */
    }
}
```

### Hello Client 里新登场的类
- **`Bootstrap`**：**客户端启动器**。注意它配通道用 `.handler(...)`（客户端只有自己这一条通道，没有子通道，所以没有 `childHandler`）。
- **`NioSocketChannel`**：Netty 对客户端 TCP 连接通道的封装。
- **`StringEncoder`**：内置出站编码器（`MessageToMessageEncoder<CharSequence>`），把 Java `String` 编成 `ByteBuf`。
- **`ChannelFutureListener`**：异步回调监听器接口，连接/写入/关闭完成后由对应的 `EventLoop` 线程自动触发 `operationComplete()`。

> **踩坑预警**：`connect()` 是异步的！如果你不等它完成（既不 `sync()` 也不挂 `Listener`）就立刻调 `channel.writeAndFlush("hello")`，大概率直接失败或抛出 **`NotYetConnectedException`**。

## 03、启动流程：每一行代码到底跑在哪个线程？

光会背代码不行，咱们把启动到收数据的每一步放到具体线程里，一眼看穿 Netty 内部发生了什么：

```text
【main 线程】
  1. new NioEventLoopGroup(1) / new NioEventLoopGroup(2)
       └─ 提前创建好 NioEventLoop 对象和各自的 Selector（注意：此时线程还没真启动！）
  2. serverBootstrap.bind(8080)
       ├─ initAndRegister()：反射 new NioServerSocketChannel → 设置 option → 加 ChannelInitializer
       ├─ channel.register(bossEventLoop)：第一次向 boss 投递任务 → boss 线程正式启动！
       └─ register0()：doRegister() 把 ssc 注册到 boss Selector（此时 interestOps = 0）→ fireChannelRegistered()

【boss EventLoop 线程】
  3. doBind0()：绑定 8080 端口 → fireChannelActive() → beginRead() → 打开 OP_ACCEPT 监听！
  4. 客户端连进来 → Selector 触发 OP_ACCEPT → ServerBootstrapAcceptor.channelRead()
       └─ 从 worker 组轮询挑一个 EventLoop → 把新 NioSocketChannel 注册过去
            → 触发 childHandler 里的 ChannelInitializer.initChannel() 搭好流水线 → 打开 OP_READ！

【worker EventLoop 线程】
  5. 客户端发数据 → Selector 触发 OP_READ → pipeline.fireChannelRead(byteBuf) → 逐个经过入站 Handler
```

你看，在业务 `Handler` 里打印 `Thread.currentThread().getName()`，看到的永远是 `nioEventLoopGroup-3-1` 这样的 worker 线程名，而不是 `main`！

## 04、EventLoop：一个工人怎么同时干 IO 和任务？

```text
┌───────────────── NioEventLoopGroup ─────────────────┐
│  EventLoop[0] = 1 条线程 + 1 个 Selector + 1 个任务队列 │
│  EventLoop[1] = 1 条线程 + 1 个 Selector + 1 个任务队列 │
│  ...                                                 │
└─────────────────────────────────────────────────────┘
```

从继承体系上看，**`EventLoop`** 既是 **`ScheduledExecutorService`**（定时任务线程池），又是 **`EventExecutor`**（单线程事件执行器）。它既能监听 IO 事件，又能跑普通异步任务（`execute()`）和定时任务（`schedule()` / `scheduleAtFixedRate()`）。

因为一条 `Channel` 一旦绑上了某个 `EventLoop`（`channel.eventLoop()` 终身不变），这条连接上的所有 IO 读写回调都在**同一条线程里串行执行**，所以单条连接内的 Handler 天生线程安全，根本不用加 `synchronized`！

### 4.1 跑普通任务与定时任务

```java
EventLoopGroup group = new NioEventLoopGroup(2);
EventLoop loop = group.next(); // 轮询挑一个工人

loop.execute(() -> System.out.println("普通任务线程: " + Thread.currentThread().getName()));
loop.schedule(() -> System.out.println("1 秒后执行"), 1, TimeUnit.SECONDS);
loop.scheduleAtFixedRate(() -> System.out.println("每秒一次心跳"), 0, 1, TimeUnit.SECONDS);

group.shutdownGracefully(); // 优雅停机，释放非守护线程
```

### 4.2 线程切换：耗时业务绝不霸占 IO 线程

如果你的业务 Handler 要查 MySQL、调 Redis 或远程 HTTP，请务必请出 **`DefaultEventExecutorGroup`**（纯业务线程组，不带 `Selector`）：

```java
EventLoopGroup boss = new NioEventLoopGroup(1);
EventLoopGroup worker = new NioEventLoopGroup();
EventExecutorGroup bizGroup = new DefaultEventExecutorGroup(4); // 专门跑耗时业务的 4 个线程

ch.pipeline().addLast(bizGroup, "biz", new ChannelInboundHandlerAdapter() {
    @Override
    public void channelRead(ChannelHandlerContext ctx, Object msg) {
        // 这里跑在 defaultEventExecutorGroup 线程，哪怕卡 500ms 也不会堵住 IO 线程！
        System.out.println("业务线程: " + Thread.currentThread().getName());
        ctx.writeAndFlush(msg); // 【爽点】Netty 内部自动把写操作切换回该 Channel 的 worker EventLoop！
    }
});
```

这里顺便分清两个容易混的调用：
- **`ctx.executor()`**：当前 Handler 绑定的执行器（指定了 `bizGroup` 就是 `bizGroup` 里的线程）；
- **`ctx.channel().eventLoop()`**：这条 Channel 终身绑定的 IO `EventLoop`。

## 05、Channel、ChannelFuture 与优雅关闭

### 5.1 `Channel` 常用方法速查

| 方法 | 作用 |
| --- | --- |
| `write(obj)` | 把消息放进出站缓冲区（**不立即刷到 Socket！**新手最容易只调 `write` 忘了 `flush`） |
| `writeAndFlush(obj)` | 写入并立即刷出，返回 `ChannelFuture`（跨线程调用安全） |
| `close()` | 异步关闭连接，返回 `ChannelFuture`，触发 `channelInactive` |
| `closeFuture()` | 返回一个「**连接一旦关闭就会完成**」的 `ChannelFuture`，用来监听断连做清理或重连 |
| `isActive()` / `isOpen()` | 是否处于活跃连接状态 / 是否已打开 |
| `eventLoop()` | 获取该连接终身绑定的 `EventLoop` |
| `alloc()` | 获取该连接关联的 **`ByteBufAllocator`**（和 `ctx.alloc()` 同义） |
| `pipeline()` | 获取该连接的 **`ChannelPipeline`** |
| `config()` | 获取 **`ChannelConfig`**（动态读写超时、TCP 参数等） |

### 5.2 `ChannelFuture` 异步结果常用方法

| 方法 | 作用与禁忌 |
| --- | --- |
| `sync()` | 阻塞当前线程直到完成，**失败会直接抛异常**（严禁在 `EventLoop` 线程里调！） |
| `await()` | 阻塞当前线程直到完成，不抛异常，需自己查 `isSuccess()`（同样严禁在 `EventLoop` 里调！） |
| `get()` / `get(timeout, unit)` | JDK 风格阻塞获取，支持超时 |
| `isDone()` / `isSuccess()` | 是否已完成 / 是否成功 |
| `cause()` | 失败时的异常对象 |
| **`addListener(ChannelFutureListener)`** | **最推荐！** 注册回调，完成后由 `EventLoop` 线程异步执行 |

> **死锁红线**：千万别在 `EventLoop` 自己的回调（比如 `channelRead`）里对同一个 `EventLoop` 的 Future 调 `sync()` 或 `await()`！那就是“自己等自己干完活”，Netty 会直接给你甩一个 **`BlockingOperationException`** 防死锁。

### 5.3 关闭连接与 `ChannelFutureListener.CLOSE`

```java
// 场景 1：写完响应立刻关闭连接（短连接神器）
ctx.writeAndFlush(response).addListener(ChannelFutureListener.CLOSE);

// 场景 2：监听被动/主动关闭事件，清理会话或发起重连
channel.closeFuture().addListener(f -> System.out.println("连接已彻底关闭，清理资源"));
```

## 06、Future 与 Promise：一个只读，一个可写

JDK 自带的 **`java.util.concurrent.Future`** 实在太憋屈了——只能调 `get()` 傻等，既不能加回调监听器，也没法手动从外部塞结果。

Netty 在 `io.netty.util.concurrent` 包下自己造了增强版 **`Future`** 和 **`Promise`**：

- **Netty `Future<V>`**：**只读的异步结果**。支持 `addListener(FutureListener)` 回调、`getNow()` 非阻塞立即拿值（未完成返回 `null`）。
- **Netty `Promise<V>`（实现类 `DefaultPromise<V>`）**：**可写的 `Future`！**（`Promise extends Future`）。你可以提前 `new DefaultPromise<>(loop)` 交给别人，业务异步算完后自己调 **`setSuccess(result)`** 或 **`setFailure(ex)`** 把结果塞进去，等待方立刻就能收到回调或从 `get()` 醒来！

```java
EventLoop loop = new NioEventLoopGroup().next();
Promise<Integer> promise = new DefaultPromise<>(loop); // 也可直接 loop.newPromise()

new Thread(() -> {
    try {
        Thread.sleep(1000);
        promise.setSuccess(123);       // 手动写入成功结果
    } catch (Exception e) {
        promise.setFailure(e);         // 手动写入失败异常
    }
}).start();

promise.addListener((FutureListener<Integer>) f -> System.out.println("回调拿到: " + f.getNow()));
System.out.println("主线程阻塞拿到: " + promise.get());
```

**典型用法**：后面手写 **RPC 客户端** 时，发送线程发完请求就创建一个 `DefaultPromise` 并按 `sequenceId` 放进 Map 等待结果；当 `EventLoop` 收到服务端响应后，按 `sequenceId` 找到对应的 `Promise` 调用 `setSuccess(response)`，就能自然完成异步通信到同步返回的衔接。

## 07、Pipeline：一条双向链表的有向流水线

```text
                ┌─────────────────── ChannelPipeline ───────────────────┐
入站（读数据）： │  HeadContext ──▶ in-1 ──▶ in-2 ──▶ TailContext        │
                │                                                       │
出站（写数据）： │  Socket ◀── HeadContext ◀── out-1 ◀── out-2 ◀── TailContext │
                └───────────────────────────────────────────────────────┘
```

### 7.1 `ctx.writeAndFlush()` vs `ctx.channel().writeAndFlush()`（面试必考！）

| 写法 | 从哪出发寻找下一个 Handler | 常见大坑 |
| --- | --- | --- |
| `ctx.fireChannelRead(msg)` | 从**当前节点**往 `tail` 方向找下一个 **Inbound** | 忘了调它，后面的入站 Handler 就再也收不到数据 |
| **`ctx.writeAndFlush(msg)`** | 从**当前节点**往 `head` 方向找上一个 **Outbound** | **如果出站编码器挂在当前业务 Handler 后面（靠近 tail），编码器根本不会被执行！** |
| **`ctx.channel().writeAndFlush(msg)`** | 永远从 **`tail`** 出发走完整条出站链 | 性能略多走几个节点，但不易漏掉编码器 |

所以写 Pipeline 顺序时有个经典黄金习惯：**解码器 → 编码器 → 业务 Handler**（把编码器放在业务 Handler 前面，靠近 `head`），这样业务里不管用 `ctx.writeAndFlush` 还是 `channel.writeAndFlush` 都能稳稳经过编码器！

### 7.2 常用编排方法
```java
ChannelPipeline p = ch.pipeline();
p.addLast("decoder", new StringDecoder());                    // 尾插并命名
p.addLast(new StringEncoder());                               // 尾插匿名
p.addFirst(new IdleStateHandler(10, 0, 0, TimeUnit.SECONDS)); // 头插（心跳检测常放最前）
p.addBefore("decoder", "log", new LoggingHandler());          // 指定节点前插入
p.remove("log");                                              // 动态移除
```

### 7.3 `SimpleChannelInboundHandler<T>`：省掉手动释放的救星

```java
public class MyHandler extends SimpleChannelInboundHandler<String> {
    @Override
    protected void channelRead0(ChannelHandlerContext ctx, String msg) {
        // 1. 只有 msg 确实是 String 类型才会进来（不匹配自动 fireChannelRead 往下传）
        // 2. channelRead0 执行完，finally 里会自动 ReferenceCountUtil.release(msg)！
        System.out.println("收到字符串: " + msg);
    }
}
```

> **两大踩坑提醒**：
> 1. 泛型 `<T>` 别写错！如果是 `ByteBuf` 却写了 `<String>`，消息会静默跳过这个 Handler。
> 2. 如果你在 `channelRead0` 里把一个 `ByteBuf` 存到成员变量或交给别的线程异步用，**必须在返回前调 `msg.retain()`**（或者直接拷贝成 `byte[]`），否则方法一返回 Netty 就自动释放了！

## 08、EmbeddedChannel：不开端口就能秒测 Handler！

写完编解码器或者想验证 Pipeline 传播顺序，根本不用费劲起服务端+客户端，Netty 贴心提供了 **`EmbeddedChannel`**（内存里的虚拟通道）：

```java
EmbeddedChannel channel = new EmbeddedChannel(
        new ChannelInboundHandlerAdapter() {
            @Override
            public void channelRead(ChannelHandlerContext ctx, Object msg) {
                System.out.println("入站收到: " + msg);
            }
        });

// 模拟网络入站数据
channel.writeInbound(ByteBufAllocator.DEFAULT.buffer().writeBytes("hello".getBytes(StandardCharsets.UTF_8)));
// 模拟业务出站写数据
channel.writeOutbound("world");
// 取出最终经过出站链处理后的结果
Object result = channel.readOutbound();
```

到这里，Netty 最核心的四个骨架组件——`Channel`、`EventLoop`、`Future/Promise` 和 `Pipeline`——都已经理顺。接下来可以继续看 [Netty ByteBuf](./netty-bytebuf.md)，了解 Netty 如何通过双指针、内存池化、引用计数和逻辑零拷贝来解决 JDK `ByteBuffer` 的痛点。

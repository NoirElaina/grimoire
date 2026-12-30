---
title: Netty 优化、RPC 与源码要点
sidebarTitle: 优化与源码
---

# Netty 优化、RPC 与源码要点

前面的内容已经足够搭建起一个可用的 Netty 服务，这一篇作为专题的最后一篇，聚焦在工程调优、综合实战和底层源码四个方向：
1. **可扩展的序列化设计**：如何利用协议头中的 1 个字节灵活切换序列化算法，以及使用 Gson 时常见的类型坑；
2. **核心 `ChannelOption` 参数调优**：理解每个常用参数在 Linux 内核或 Netty 内部对应的真实含义；
3. **手写迷你 RPC 框架**：把自定义协议、JDK 动态代理、长连接复用和 `Promise` 异步转同步串成闭环；
4. **Netty 核心源码主线**：梳理 `bind` 启动流程、`NioEventLoop` 优化细节以及 `accept` / `read` 执行链路。

## 01、扩展序列化算法：协议头里 1 个字节的威力

还记得上一篇自定义协议头里留的那 **1 个字节「序列化算法」**吗？这就是面向接口编程的经典扩展点！

```java
public interface Serializer {
    byte getType();                                  // 算法编号（写进协议头）
    byte[] serialize(Object object);                 // 对象 → 字节数组
    <T> T deserialize(byte[] bytes, Class<T> clazz); // 字节数组 → 对象
}
```

两个经典实现（Java 原生 vs JSON/Gson）：
```java
public class JavaSerializer implements Serializer {
    @Override
    public byte getType() { return 0; }

    @Override
    public byte[] serialize(Object object) {
        try (ByteArrayOutputStream bos = new ByteArrayOutputStream();
             ObjectOutputStream oos = new ObjectOutputStream(bos)) {
            oos.writeObject(object);
            return bos.toByteArray();
        } catch (IOException e) {
            throw new RuntimeException("序列化失败", e);
        }
    }

    @Override
    @SuppressWarnings("unchecked")
    public <T> T deserialize(byte[] bytes, Class<T> clazz) {
        try (ObjectInputStream ois = new ObjectInputStream(new ByteArrayInputStream(bytes))) {
            return (T) ois.readObject();
        } catch (Exception e) {
            throw new RuntimeException("反序列化失败", e);
        }
    }
}

public class JsonSerializer implements Serializer {
    private final Gson gson = new Gson();

    @Override
    public byte getType() { return 1; }

    @Override
    public byte[] serialize(Object object) {
        return gson.toJson(object).getBytes(StandardCharsets.UTF_8);
    }

    @Override
    public <T> T deserialize(byte[] bytes, Class<T> clazz) {
        return gson.fromJson(new String(bytes, StandardCharsets.UTF_8), clazz);
    }
}
```

编解码器里通过 `SerializerFactory`（内部 `Map<Byte, Serializer>`）按字节路由：
```java
// encode：写入序列化算法编号
out.writeByte(serializer.getType());
out.writeInt(body.length);
out.writeBytes(body);

// decode：按读到的编号取回对应实现
Serializer serializer = SerializerFactory.get(serializerType);
Message message = serializer.deserialize(body, messageClass);
```

### 生产序列化怎么选？
| 方式 | 体积 | 性能 | 可读性 | 安全性 | 推荐场景 |
| --- | --- | --- | --- | --- | --- |
| **Java 原生** | 大 | 差 | 差（二进制） | **差（反序列化漏洞）** | 仅限学习演示，**禁上生产** |
| **JSON（Gson/Jackson）** | 中 | 中 | 好 | 注意多态类型 | 对外 API、调试友好 |
| **Protobuf** | **极小** | **极快** | 需 `.proto` 定义 | 好 | 内部 RPC、高频大流量 |

> **Gson 两个著名大坑**：
> 1. 字段声明为 `Object` 时，Gson 反序列化出来会变成 `LinkedTreeMap`，整数会全变成 `Double`，强转 `Integer` 直接 `ClassCastException`（需指定具体类型或配合 `TypeToken` 二次转换）；
> 2. 被反序列化的类需要有无参构造器。

Protobuf / gRPC 的深度用法见 [Protobuf 使用笔记](/notes/java-backend/protobuf) 与 [gRPC 使用笔记](/notes/java-backend/grpc)。

## 02、参数调优：每个 `ChannelOption` 背后到底在调什么？

| 参数常量 | 配置位置 | 作用与默认值 | 生产建议 |
| --- | --- | --- | --- |
| **`CONNECT_TIMEOUT_MILLIS`** | 客户端 `.option()` | TCP 建连超时，默认 `30000ms` | 设 **`500–3000ms`**，默认 30 秒发现故障太慢 |
| **`SO_BACKLOG`** | 服务端 `.option()` | **已完成三次握手等待 `accept()` 的全连接队列长度**（默认 `NetUtil.SOMAXCONN`，Linux 常见 `4096`） | 高并发建连调至 `1024+`（同时关注 `/proc/sys/net/core/somaxconn`） |
| **`TCP_NODELAY`** | `.childOption()`（客户端 `.option()`） | 是否禁用 **Nagle 算法**（默认 `false`） | 游戏 / IM / RPC 等**低延迟小包场景必须设为 `true`！** |
| **`SO_KEEPALIVE`** | `.childOption()` | OS 内核 TCP 保活探测（默认 `false`） | 可开，但应用层心跳更及时可控 |
| **`SO_RCVBUF` / `SO_SNDBUF`** | `.childOption()` | 内核 TCP 收发缓冲区大小 | 通常交给 OS 动态自动调优，不建议硬编码写死 |
| **`ALLOCATOR`** | `.childOption()` | `ByteBufAllocator`，默认 `PooledByteBufAllocator.DEFAULT`（池化 + 直接内存） | 保持默认即可 |
| **`RCVBUF_ALLOCATOR`** | `.childOption()` | **Netty 应用层每次 `read()` 分配的接收 `ByteBuf` 大小策略**，默认 `AdaptiveRecvByteBufAllocator`（初始 2048，自适应扩缩） | 保持默认自适应（测试半包可用 `FixedRecvByteBufAllocator(16)`） |
| **`WRITE_BUFFER_WATER_MARK`** | `.childOption()` | 出站写缓冲高低水位（默认 32KB / 64KB） | 配合 `channel.isWritable()` 做背压防 OOM |

### 几个最容易混淆的底层细节
1. **`CONNECT_TIMEOUT_MILLIS` 源码怎么实现的？**
   在 `Bootstrap.doResolveAndConnect0()` 里，Netty 用 `channel.eventLoop().schedule(...)` 挂了一个定时任务；超时还没连上就关掉 Channel 并把 `ChannelPromise` 置为 `ConnectTimeoutException` 失败，连上则取消定时任务。
2. **`SO_BACKLOG` 不是「最大并发连接数」！**
   它只是全连接队列的排队长度（用 `ss -lnt` 的 `Send-Q` 查看）。队满时服务端丢弃 ACK 导致客户端重传或超时。
3. **Linux 别忘了调 `ulimit -n`**
   每个 Socket 占一个文件描述符（fd），默认 `1024` 很容易吃出 `Too many open files`。生产环境一般调至 `65535` 以上（`/etc/security/limits.conf`）。
4. **`RCVBUF_ALLOCATOR` ≠ `SO_RCVBUF`**：前者是 Netty 应用层分配的 `ByteBuf` 容量，后者是 Linux 内核接收缓冲区。

## 03、手写迷你 RPC 框架：把全套知识串成闭环

RPC 的本质只有三块积木：**协议（带 `sequenceId`） + 动态代理（`Proxy`） + 异步转同步（`Promise`）**。

```text
客户端                                              服务端
Proxy 动态代理                                       RpcServer
  ├─ 组装 RpcRequestMessage(sequenceId...)             ├─ ConcurrentHashMap 注册 接口 → 实现类
  ├─ 通过长连接 Channel 发出去                           ├─ 收到请求后反射 method.invoke()
  └─ 按 sequenceId 把 Promise 挂进 pending Map          └─ 封装 RpcResponseMessage(sequenceId...) 写回
        ◀─────────── 收到响应，按 sequenceId 唤醒 Promise ───────────┘
```

### 3.1 消息体与服务端处理器
```java
public class RpcRequestMessage extends Message {
    private int sequenceId;
    private String interfaceName;
    private String methodName;
    private Class<?>[] parameterTypes;
    private Object[] parameterValue;
}

public class RpcResponseMessage extends Message {
    private int sequenceId;
    private Object returnValue;
    private Exception exceptionValue;
}
```

服务端 **`RpcRequestMessageHandler`**（注意：`method.invoke()` 抛的业务异常会被包在 `InvocationTargetException` 里，记得 `e.getCause()` 解包放进 `exceptionValue` 回传；且真实生产里耗时反射调用必须扔进业务线程池，别阻塞 `EventLoop`！）：
```java
public class RpcRequestMessageHandler extends SimpleChannelInboundHandler<RpcRequestMessage> {
    private final Map<String, Object> services = new ConcurrentHashMap<>();

    public void registerService(String interfaceName, Object service) {
        services.put(interfaceName, service);
    }

    @Override
    protected void channelRead0(ChannelHandlerContext ctx, RpcRequestMessage request) {
        RpcResponseMessage response = new RpcResponseMessage();
        response.setSequenceId(request.getSequenceId());
        try {
            Object service = services.get(request.getInterfaceName());
            Method method = service.getClass()
                    .getMethod(request.getMethodName(), request.getParameterTypes());
            Object result = method.invoke(service, request.getParameterValue());
            response.setReturnValue(result);
        } catch (Exception e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            response.setExceptionValue(new Exception("远程调用出错: " + cause.getMessage()));
        }
        ctx.writeAndFlush(response);
    }
}
```

### 3.2 客户端动态代理 + `Promise` 挂起与唤醒
```java
public class RpcClient {
    private final Channel channel; // 复用的长连接
    // 存放「已发出、等待响应」的请求：sequenceId → Promise
    private final Map<Integer, Promise<RpcResponseMessage>> pending = new ConcurrentHashMap<>();
    private final AtomicInteger sequence = new AtomicInteger();

    public RpcClient(Channel channel) {
        this.channel = channel;
    }

    /** 由入站 RpcResponseMessageHandler 调用 */
    public void complete(RpcResponseMessage response) {
        Promise<RpcResponseMessage> promise = pending.remove(response.getSequenceId());
        if (promise == null) return; // 已被超时清理，直接忽略
        if (response.getExceptionValue() != null) {
            promise.setFailure(response.getExceptionValue());
        } else {
            promise.setSuccess(response);
        }
    }

    @SuppressWarnings("unchecked")
    public <T> T getProxy(Class<T> serviceInterface) {
        return (T) Proxy.newProxyInstance(
                serviceInterface.getClassLoader(),
                new Class[]{serviceInterface},
                (proxy, method, args) -> {
                    if (method.getDeclaringClass() == Object.class) {
                        return method.invoke(this, args);
                    }
                    int id = sequence.incrementAndGet();
                    RpcRequestMessage request = new RpcRequestMessage(
                            id, serviceInterface.getName(), method.getName(),
                            method.getParameterTypes(), args);

                    Promise<RpcResponseMessage> promise = channel.eventLoop().newPromise();
                    pending.put(id, promise);

                    channel.writeAndFlush(request).addListener((ChannelFutureListener) f -> {
                        if (!f.isSuccess()) {
                            Promise<RpcResponseMessage> p = pending.remove(id);
                            if (p != null) p.tryFailure(f.cause());
                        }
                    });

                    try {
                        // 【警告】只能在业务线程阻塞等待，严禁在 EventLoop 线程调用！
                        RpcResponseMessage response = promise.get(5, TimeUnit.SECONDS);
                        if (response.getExceptionValue() != null) {
                            throw response.getExceptionValue();
                        }
                        return response.getReturnValue();
                    } catch (TimeoutException e) {
                        pending.remove(id); // 及时清理防内存泄漏
                        throw new RuntimeException("RPC 调用超时: " + method.getName(), e);
                    }
                });
    }
}
```

### 3.3 这个迷你 RPC 留给面试官追问的优化点
- **EventLoop 死锁风险**：`promise.get()` 会阻塞，生产应支持返回 `CompletableFuture` 异步调用。
- **单连接瓶颈 & 高可用**：缺乏连接池、断线重连、注册中心（Nacos）、负载均衡与熔断降级（生产直接上 **Dubbo / gRPC**）。
- **JSON 多态反序列化坑**：`Object returnValue` 用 Gson 会退化成 `LinkedTreeMap`。

## 04、面试必背：Netty 核心源码主线全景

面试官问源码很少让你背行号，要的是你把**流程主线和设计巧思**说透。

### 4.1 服务端 `bind()` 启动主线
```text
ServerBootstrap.bind(8080)
  └─ AbstractBootstrap.doBind()
       ├─ initAndRegister()
       │    ├─ channelFactory.newChannel()        → 反射创建 NioServerSocketChannel
       │    ├─ init(channel)                      → 设置 option，往 Pipeline 挂 ChannelInitializer
       │    │                                       （里面会在注册后把 ServerBootstrapAcceptor 加到末尾）
       │    └─ channel.register(bossEventLoop)
       │         └─ eventLoop.execute(...)        → 【懒启动！】第一次提交任务才真正启动 boss 线程
       │              └─ AbstractChannel.register0()
       │                   ├─ doRegister()        → JDK channel.register(selector, 0, this)
       │                   └─ fireChannelRegistered()
       └─ doBind0() → HeadContext.bind() → NioServerSocketChannel.doBind()
            └─ 端口绑定成功 → fireChannelActive()
                 └─ HeadContext.channelActive() → beginRead() → 打开 SelectionKey.OP_ACCEPT！
```

### 4.2 `NioEventLoop` 四大核心优化与面试亮点
1. **Selector 创建早、线程启动懒**：`new NioEventLoopGroup()` 时就 `openSelector()` 了，但线程直到第一次 `execute()` 任务（`ST_NOT_STARTED → ST_STARTED`）才通过 `ThreadPerTaskExecutor` 创建启动。
2. **用数组替换 JDK 的 `HashSet`**：`openSelector()` 通过反射把 JDK Selector 内部的 `selectedKeys` 从 `HashSet` 替换成自研的数组结构 **`SelectedSelectionKeySet`**（`O(1)` 尾插、遍历快、无哈希装箱），同时保留 `unwrappedSelector`。
3. **CAS `wakenUp` 减少无效系统调用**：`wakeup()` 时先用 `AtomicBoolean wakenUp.compareAndSet(false, true)`，抢到了才真正调 `selector.wakeup()`，避免多线程并发投递任务时疯狂调用 `eventfd` 系统调用。
4. **修复著名的 JDK epoll 空轮询 Bug**：Linux 早期内核偶尔会出现 `epoll_wait` 在没有事件且未超时的情况下反复提前返回 `0`，把 CPU 烧到 100%。Netty 计数连续空返回次数 **`selectCnt`**，一旦超过阈值 **`512`**（`SELECTOR_AUTO_REBUILD_THRESHOLD`），果断调用 **`rebuildSelector()`** 重建一个全新的 `Selector` 并把旧连接迁移过去！
5. **`ioRatio`（默认 `50`）平衡 IO 与异步任务**：按比例限制 `runAllTasks()` 执行时长，防止海量定时/普通任务把 IO 读写饿死。

### 4.3 `accept` 与 `read` 源码主线
- **`accept` 链路**：`NioMessageUnsafe.read()` → `doReadMessages()` 调 `ServerSocketChannel.accept()` → 包装成 `NioSocketChannel` → `pipeline.fireChannelRead()` → **`ServerBootstrapAcceptor.channelRead()`** 设置 `childOption` 并注册到 `worker` 的某个 `EventLoop`。
- **`read` 链路**：`NioByteUnsafe.read()` → `allocHandle.allocate(allocator)` 动态分配 `ByteBuf` → `javaChannel.read(byteBuf)` → `pipeline.fireChannelRead(byteBuf)` 从 `HeadContext` 开始一路传播；读到 `-1` 触发 `fireChannelInactive()` 并关闭连接；循环结束调 `fireChannelReadComplete()` 并反馈本次读取字节数给 `AdaptiveRecvByteBufAllocator` 动态调整下次缓冲大小。

### 4.4 一句话总结：Netty 到底为什么这么快？
**主从 Reactor 多路复用模型 + 单 `Channel` 绑定单 `EventLoop` 串行无锁 + jemalloc 池化堆外 `ByteBuf`（低 GC、少拷贝） + OS/应用层双层零拷贝 + 自研 `SelectedSelectionKeySet` 与空轮询自愈机制！**

到这里，Netty 专题从原生 NIO 到框架核心、协议实战、调优与源码主线就全部覆盖完了。平时写代码需要速查配置可以直接看 [Netty 使用笔记](/notes/java-backend/netty)，想进一步了解工业级序列化和 RPC 可以接着读 [Protobuf 使用笔记](/notes/java-backend/protobuf) 和 [gRPC 使用笔记](/notes/java-backend/grpc)。

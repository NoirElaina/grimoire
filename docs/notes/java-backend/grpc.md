---
title: gRPC 使用笔记
sidebarTitle: gRPC
---

# gRPC 使用笔记

在微服务内部通信里，如果服务之间只是低频的 CRUD 交互，HTTP/1.1 加 JSON（比如 [OpenFeign](./openfeign.md)）已经足够好用；但一旦遇到高并发网关到逻辑层的长连接转发、跨语言服务（Java 调 Go/Rust/Python）或者需要服务端持续推送流数据的场景，JSON 的文本解析开销和 HTTP/1.1 的队头阻塞就会成为明显瓶颈。gRPC 基于 **HTTP/2 多路复用**和 **[Protobuf](./protobuf.md) 二进制强契约**，在吞吐量、延迟和跨语言契约一致性上都有明显优势。

## 依赖管理与代码生成体系

原生 Java 接入 gRPC 时，推荐使用 `io.grpc:grpc-bom` 统一锁定版本（例如 `1.77.1`），避免 `grpc-netty-shaded`、`grpc-protobuf` 和 `grpc-stub` 之间出现小版本漂移：

```xml
<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>io.grpc</groupId>
      <artifactId>grpc-bom</artifactId>
      <version>1.77.1</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
  </dependencies>
</dependencyManagement>

<dependencies>
  <!-- 内置重定位后的 Netty 传输层，避免与业务项目自身的 Netty 版本冲突 -->
  <dependency>
    <groupId>io.grpc</groupId>
    <artifactId>grpc-netty-shaded</artifactId>
  </dependency>
  <!-- Protobuf 序列化适配层 -->
  <dependency>
    <groupId>io.grpc</groupId>
    <artifactId>grpc-protobuf</artifactId>
  </dependency>
  <!-- 客户端 Stub 与服务端 BindableService 基础类 -->
  <dependency>
    <groupId>io.grpc</groupId>
    <artifactId>grpc-stub</artifactId>
  </dependency>
</dependencies>
```

如果是 Spring Boot 4 / Spring gRPC 生态的新项目，也可以直接引入官方 `spring-grpc-spring-boot-starter`，把 Server 生命周期、Channel 工厂和全局拦截器交给 Spring 自动装配；如果像即时通讯网关那样已经重度依赖自定义 Netty 和线程池模型，直接使用 `grpc-netty-shaded` 手动掌控 `ServerBuilder` 与 `ManagedChannelBuilder` 反而更透明。

当 `.proto` 文件定义了一个 `ImLogicService` 后，`protoc-gen-grpc-java` 插件会自动生成 `ImLogicServiceGrpc` 类，里面包含四个关键入口：

- `ImLogicServiceImplBase`：服务端抽象基类，业务服务继承它并重写 RPC 方法，每个方法都接收请求对象和一个 `StreamObserver<Resp>` 回调。
- `ImLogicServiceBlockingStub`：同步阻塞客户端，调用即等待响应返回，适合常规业务线程或虚拟线程（Virtual Threads）场景。
- `ImLogicServiceFutureStub`：基于 Guava `ListenableFuture` 的异步客户端，只支持 Unary（一元）调用，适合做并发扇出（Fan-out）聚合。
- `ImLogicServiceStub`（AsyncStub）：全异步非阻塞客户端，基于 `StreamObserver` 回调，支持所有四种 RPC 模式（包括双向流）。

## 服务端实战：线程池隔离、消息上限与优雅停机

写 gRPC 服务端最容易踩的两个线上事故，一是**忘了指定自定义业务线程池**，二是**忘了在 `StreamObserver` 里收尾**。先看一个规范的服务端实现与启动模板：

```java
public class ImLogicServiceImpl extends ImLogicServiceGrpc.ImLogicServiceImplBase {

    @Override
    public void sendMessage(SendMsgReq req, StreamObserver<SendMsgResp> responseObserver) {
        try {
            // 若客户端已超时取消，尽早中断无效计算与下游 DB 写入
            if (Context.current().isCancelled()) {
                responseObserver.onError(Status.CANCELLED.withDescription("client cancelled").asRuntimeException());
                return;
            }
            SendMsgResp resp = bizService.handleSend(req);
            responseObserver.onNext(resp);
            responseObserver.onCompleted();
        } catch (BizException ex) {
            // 业务可预期错误也可放进响应体，或映射为规范的 Status
            responseObserver.onError(
                Status.INVALID_ARGUMENT.withDescription(ex.getMessage()).asRuntimeException()
            );
        } catch (Throwable t) {
            responseObserver.onError(
                Status.INTERNAL.withDescription("internal server error").withCause(t).asRuntimeException()
            );
        }
    }
}
```

服务端启动构建时，必须显式接管线程池、报文大小限制和优雅停机钩子：

```java
ExecutorService grpcBizExecutor = new ThreadPoolExecutor(
    16, 64, 60L, TimeUnit.SECONDS,
    new ArrayBlockingQueue<>(2048),
    new NamedThreadFactory("grpc-biz-"),
    new ThreadPoolExecutor.AbortPolicy()
);

Server server = Grpc.newServerBuilderForPort(9090, InsecureServerCredentials.create())
    .executor(grpcBizExecutor)               // 关键：替代默认的无界 CachedThreadPool
    .maxInboundMessageSize(8 * 1024 * 1024)  // 默认 4 MiB，按业务实际载荷显式约束
    .addService(new ImLogicServiceImpl())
    .intercept(new TraceServerInterceptor())
    .build()
    .start();

Runtime.getRuntime().addShutdownHook(new Thread(() -> {
    server.shutdown(); // 停止接收新流，等待在途 RPC 完成
    try {
        if (!server.awaitTermination(15, TimeUnit.SECONDS)) {
            server.shutdownNow();
        }
    } catch (InterruptedException e) {
        server.shutdownNow();
        Thread.currentThread().interrupt();
    } finally {
        grpcBizExecutor.shutdown();
    }
}));
```

这里有三个底层原因必须吃透：

1. **为什么必须显式配置 `.executor(...)`**：gRPC Java 默认使用一个近乎无界的 `CachedThreadPool` 执行业务方法。一旦下游 MySQL 抖动，大量并发请求涌入，默认线程池会疯狂创建成千上万个操作系统线程，直接把容器打到 `OutOfMemoryError: unable to create native thread`。显式传入有界队列的 `ThreadPoolExecutor`（参见 [Java 线程池](./java-thread-pools.md)），才能把压力挡在可控边界内。
2. **`StreamObserver` 必须有明确终态**：每个 Unary 请求的 `responseObserver` 最终必须要么执行 `onNext(...)` + `onCompleted()`，要么执行 `onError(...)`。如果某个分支漏调了 `onCompleted()`，客户端连接就会一直挂死直到触发 Deadline 超时，服务端内存里的流上下文也会持续泄漏。
3. **`maxInboundMessageSize` 默认 4 MiB**：gRPC 并非大文件传输协议，不要动辄把它调成几百 MB 塞整段视频或超大附件；大对象应走对象存储（OSS/S3），gRPC 里只传签名 URL 和元信息。

## 客户端实战：Channel 复用与 Deadline 级联传递

很多新手用 gRPC 会像用短连接工具一样，每次调用都 `ManagedChannelBuilder.forAddress(...).build()` 再 `shutdown()`，这会直接毁掉 HTTP/2 多路复用的全部性能优势。

- **`ManagedChannel` 按目标服务全局单例复用**：一个 `ManagedChannel` 内部维护了到目标地址的 TCP/HTTP2 长连接池、名称解析器（`NameResolver`）和负载均衡器（`LoadBalancer`）。全应用针对同一个下游服务只需维护一个长生命周期的 `ManagedChannel`，仅在进程退出时关闭；轻量的 `Stub` 可以基于同一个 `ManagedChannel` 随时派生，且线程安全。
- **每次调用必须绑定 `withDeadlineAfter`**：不要裸调不设超时的 Stub。Deadline 的强大之处在于它会被自动编码进 `grpc-timeout` 请求头沿整条微服务调用链向下传递：如果 A 调 B 给了 2 秒预算，B 处理 500ms 后再调 C，C 收到的剩余预算自动只剩 1.5 秒；一旦超时，整条链路上的 `Context.current().isCancelled()` 都会变为 `true`，避免下游继续空跑早就被上游放弃的慢查询。

```java
SendMsgResp resp = blockingStub
    .withDeadlineAfter(1500, TimeUnit.MILLISECONDS)
    .sendMessage(req);
```

## 四种 RPC 模式与流式背压

gRPC 基于 HTTP/2 的 Stream 抽象，天然支持四种通信模式：

<NoteTree :nodes="[
  {
    name: 'gRPC 四种通信模式',
    tag: 'HTTP/2 Streams',
    note: '同一条 TCP 连接上可并发复用成百上千条逻辑流',
    children: [
      { name: 'Unary RPC（一元调用）', tag: '1 Req -> 1 Resp', note: '最常用，90% 以上微服务内部接口都属此类，语义最贴近普通方法调用' },
      { name: 'Server Streaming（服务端流）', tag: '1 Req -> N Resp', note: '客户端发一次订阅请求，服务端持续推送行情、日志流或大结果集分片' },
      { name: 'Client Streaming（客户端流）', tag: 'N Req -> 1 Resp', note: '客户端分批上报监控埋点或分片数据，发送完毕后服务端汇总返回一个结果' },
      { name: 'Bidirectional Streaming（双向流）', tag: 'N Req <-> N Resp', note: '双方独立读写，典型用于 IM 网关与逻辑层之间的长连接消息双向转发' }
    ]
  }
]" />

使用流式 RPC（尤其是服务端高速推流）时，最容易忽略**背压（Backpressure）**。如果服务端在 `while` 循环里疯狂调 `responseObserver.onNext(chunk)`，而客户端消费很慢，未发出的帧会在 Netty 写缓冲区里越积越多，最终撑爆堆外内存。正确的做法是把 `responseObserver` 强转为 `ServerCallStreamObserver`，在发送前检查 `isReady()`，并注册 `setOnReadyHandler(...)`，等底层写缓冲区水位降下来后再继续推下一批数据。

## 状态码分层、Metadata 透传与 Keepalive

### 传输层 `Status.Code` 与业务错误码分层

`io.grpc.Status.Code` 表达的是 RPC 协议与基础设施层面的结果（如 `OK`、`INVALID_ARGUMENT`、`DEADLINE_EXCEEDED`、`UNAVAILABLE`、`PERMISSION_DENIED`、`RESOURCE_EXHAUSTED`）。对于“库存不足”、“余额不够”、“重复下单”这类正常的业务语义拒绝，更推荐返回 `Status.OK` 并在 Protobuf 响应体里携带清晰的 `biz_code` 与 `message`——这样既不会污染监控面板上的 RPC 失败率，也能让熔断器精准区分“服务挂了”和“用户余额不足”。

### `Metadata` 与拦截器

gRPC 里的 `Metadata` 等价于 HTTP/2 Header，常用于透传 `x-trace-id`、租户 ID 或鉴权令牌。定义 `Metadata.Key` 时有两个硬规则：**Key 名称必须全小写**（HTTP/2 协议强制要求），如果要传二进制载荷，Key 必须以 `-bin` 结尾并用 `Metadata.BINARY_BYTE_MARSHALLER` 编解码。通过实现 `ClientInterceptor` 和 `ServerInterceptor`，可以像 OpenFeign 的 `RequestInterceptor` 一样透明完成链路追踪上下文注入与耗时打点。

### Keepalive 与负载均衡坑

长连接闲置一段时间后容易被中间的四层代理（LVS、NAT 网关、云厂商 SLB）静默掐断，因此往往需要开启 HTTP/2 Ping 保活。但客户端的 `keepAliveTime` 绝对不能比服务端的 `permitKeepAliveTime` 更激进，否则服务端会判定客户端在恶意发 Ping 攻击，直接返回 `GOAWAY` 并附带 **`ENHANCE_YOUR_CALM`（`too_many_pings`）** 强行踢断连接。两端参数必须成对协商，一般服务端放宽 `permitKeepAliveTime(30, TimeUnit.SECONDS)` 并按需开启 `permitKeepAliveWithoutCalls(true)`。

在负载均衡上，gRPC 客户端默认策略是 **`pick_first`**——也就是说，哪怕 DNS 或服务发现返回了 5 个后端 IP，默认也只会盯死第一个建连成功的节点打流量！在 Kubernetes 无头服务（Headless Service）或对接 [Nacos](./nacos.md) 时，要么在 `ManagedChannelBuilder` 上显式指定 `.defaultLoadBalancingPolicy("round_robin")` 配合自定义 `NameResolver`，要么交给 Service Mesh / L7 代理（Envoy）做按请求的 HTTP/2 负载均衡。

## 什么时候不该用 gRPC

技术选型没有银弹：如果是面向浏览器直连的常规业务 API（不想额外维护 gRPC-Web 代理）、需要给外部第三方合作伙伴对接的开放平台接口，或者团队内部只是低频后台管理系统，直接用标准 HTTP/JSON + OpenAPI 往往开发调试成本更低、抓包排障更直观；把 gRPC 留给内部高频链路、流式推送、低延迟网关转发和跨语言强契约场景，才能发挥它的最大收益。契约设计与演进规则请继续看 [Protobuf 使用笔记](./protobuf.md)。

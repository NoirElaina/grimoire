---
title: Netty 专题总览
sidebarTitle: 专题首页
---

# Netty 学习笔记：从手写 NIO 到吃透高性能网络框架

在 Java 后端开发中，只要往中间件或高并发网络通信方向深入一点，几乎都会遇到 **Netty**。Dubbo 的 RPC 通信、RocketMQ 的消息收发、gRPC-Java 的底层传输、Elasticsearch 的节点间通信，以及 Redisson 客户端，它们的网络层都构建在 Netty 之上。

很多人会问：JDK 自己不是已经提供了 NIO 吗，为什么不直接用原生 NIO？

原生 NIO 确实解决了「一个线程管理海量连接」的问题，但它只提供了最底层的零件，把大量繁琐且极易出错的工程细节都留给了开发者自己处理：
- `Selector` 的多路复用事件循环和 JDK 早期的 epoll 空轮询 Bug 需要自己兜底；
- 主从 Reactor 线程模型（boss / worker 分工）与跨线程注册必须手动编写队列和唤醒逻辑；
- `ByteBuffer` 只有一个位置指针，读写切换全靠 `flip` / `clear` / `compact`，而且容量固定不能自动扩容；
- TCP 黏包与半包拆解、心跳保活、断线重连、堆外内存池化和泄漏检测都需要从头实现。

Netty 做的事情，就是把这些通用且棘手的底层机制封装成结构清晰、经过大规模生产验证的组件，让业务代码只需要聚焦在「收到数据后怎么处理」。

这个专题会沿着 **NIO 原生原理 → Netty 核心组件 → 协议设计与长连接实战 → 参数调优、手写 RPC 与核心源码** 的顺序逐步展开。文中出现的每一个关键类、接口和核心方法，都会结合它的底层机制讲清楚用途，读完之后既能写代码，也能把背后的原理串成一条线。

如果你已经会用 Netty，只想快速查生产参数配置和避坑清单，可以直接看 [Netty 使用笔记](/notes/java-backend/netty)。

> **版本说明**：本专题所有代码示例默认基于 **JDK 8 + Netty 4.1.x**（经典的 `NioEventLoopGroup` 写法）。Netty 4.2 把底层 IO 实现抽象成了 `IoHandler`，启动写法变为 `MultiThreadIoEventLoopGroup(..., NioIoHandler.newFactory())`，但 Reactor 线程模型、Pipeline、ByteBuf 这些核心思想和底层机制完全一致。

## 一、知识地图

学底层框架时，先看清全局再钻细节会轻松很多，整条学习路线可以这样划分：

```text
Netty 学习路线（从地基到高楼）
  ├── 第一阶段：NIO 基础（把地基打牢，看懂 Netty 为什么这么设计）
  │     ├── NIO 基础与 Selector：三大组件、服务器四版演进、事件循环骨架、FileChannel / Files
  │     ├── 阻塞/非阻塞与 Selector 实战：accept、read、cancel、key.remove() 的每一个坑
  │     ├── 消息边界与可写事件：长度字段拆包、半包保留、Buffer 扩容、OP_WRITE 待写队列
  │     ├── 多线程优化与概念剖析：boss / worker 分工、任务队列 + wakeup、多 worker 轮询
  │     ├── IO 模型与零拷贝：BIO / NIO / 多路复用 / AIO、select/poll/epoll、mmap、sendfile
  │     └── ByteBuffer 核心方法：四个指针不变量、flip/clear/compact/rewind/mark、堆内堆外
  ├── 第二阶段：Netty 入门（把 NIO 的概念和 Netty 四件套一一对上号）
  │     ├── Netty 入门：核心心智模型、Hello Server/Client、EventLoop、Channel、Future/Promise、Pipeline
  │     └── Netty ByteBuf：池化分配、双指针结构、自动扩容、引用计数防泄漏、零拷贝视图
  ├── 第三阶段：Netty 进阶（真正上生产写业务协议和长连接服务）
  │     └── Netty 进阶：黏包半包与滑动窗口、四大解码器、Redis/HTTP/自定义协议、聊天室与心跳
  └── 第四阶段：优化、RPC 与源码（面试加分 + 线上调优排障）
        └── 优化、RPC 与源码：序列化扩展、核心参数调优、手写 RPC、启动/EventLoop/accept/read 源码
```

## 二、篇目导读：每一篇解决什么问题

### 1. NIO 基础篇

| 笔记 | 核心内容 |
| --- | --- |
| [NIO 基础与 Selector](./nio-basics.md) | 认识 `Channel` / `Buffer` / `Selector` 三大件、服务器四版演进史、Selector 最小可运行骨架、消息边界与可写事件雏形、boss/worker 思路、IO 模型、零拷贝、文件编程 |
| [阻塞/非阻塞与 Selector 实战](./nio-selector.md) | 阻塞与非阻塞模式在代码和调试中的真实差异、`Selector` 注册与 `SelectionKey` 状态机、`accept` / `cancel` / `read` / `remove` 全流程避坑、完整服务端模板 |
| [消息边界与可写事件](./nio-boundary.md) | 长度字段拆包循环、半包 `mark` / `reset` / `compact`、单条消息超过 Buffer 时的扩容策略、会话对象附件设计、写不完的待写队列 + `OP_WRITE` 状态机 |
| [多线程优化与概念剖析](./nio-multithread.md) | boss / worker 多线程 Reactor 模型、跨线程注册卡死的底层原因、任务队列 + `wakeup()` 标准解法、多 worker 轮询、Stream vs Channel |
| [IO 模型与零拷贝](./nio-io-models.md) | 四种 OS IO 模型深度对比、多路复用 `select` / `poll` / `epoll` 底层差异、异步 IO（AIO）代码示例、`mmap` / `sendfile` / `DirectByteBuffer` 零拷贝原理 |
| [ByteBuffer 核心方法](./bytebuffer.md) | 四个指针的铁律不变量、`flip` / `clear` / `compact` / `rewind` / `mark` / `reset` 源码解析、堆内与堆外内存对比、编码转换、分散读集中写、半包解析实战 |

### 2. Netty 入门篇

| 笔记 | 核心内容 |
| --- | --- |
| [Netty 入门](./netty-basics.md) | 建立正确的 Netty 流水线心智模型、Hello Server/Client 启动全流程、`EventLoop` 分工与线程切换、`Channel` / `ChannelFuture` 异步关闭、`Future` / `Promise`、`Pipeline` 责任链与 `EmbeddedChannel` |
| [Netty ByteBuf](./netty-bytebuf.md) | 池化与非池化创建、双指针结构与自动扩容、引用计数与头尾释放源码、`slice` / `duplicate` / `CompositeByteBuf` 逻辑零拷贝、与 JDK `ByteBuffer` 全面对比 |

### 3. Netty 进阶篇

| 笔记 | 核心内容 |
| --- | --- |
| [Netty 进阶](./netty-advanced.md) | 黏包半包本质与 TCP 滑动窗口、四种帧解码器（短连接 / 定长 / 分隔符 / LTC 长度字段）、Redis / HTTP / 自定义二进制协议设计、`@Sharable` 线程安全、完整聊天室与空闲检测心跳 |

### 4. 优化、RPC 与源码篇

| 笔记 | 核心内容 |
| --- | --- |
| [优化、RPC 与源码](./netty-optimize.md) | 扩展序列化算法（Java / JSON）、生产级参数调优（超时 / `backlog` / `ulimit` / `TCP_NODELAY` / 内存分配器 / `RCVBUF_ALLOCATOR`）、手写简易 RPC、核心启动与 `EventLoop` / `accept` / `read` 源码主线 |

## 三、学习顺序建议

1. 先看 [NIO 基础与 Selector](./nio-basics.md) 和 [阻塞/非阻塞与 Selector 实战](./nio-selector.md)，把 `position / limit / flip / compact` 和 `Selector` 事件循环理顺，后面看 Netty 的 `EventLoop` 就不需要死记硬背。
2. 接着看 [消息边界与可写事件](./nio-boundary.md)、[多线程优化与概念剖析](./nio-multithread.md)、[IO 模型与零拷贝](./nio-io-models.md)，把一个能跑通的 Selector 示例补全到接近生产的并发模型；[ByteBuffer 核心方法](./bytebuffer.md) 可以随时当手册查阅。
3. 然后进入 [Netty 入门](./netty-basics.md) 和 [Netty ByteBuf](./netty-bytebuf.md)，对照前面手写过的 NIO 代码去理解 `EventLoop`、`Pipeline`、`Promise` 和 `ByteBuf`，很多设计动机自然就通了。
4. 业务开发中最常用的是 [Netty 进阶](./netty-advanced.md) 里的帧解码器、自定义协议和空闲心跳检测。
5. 最后阅读 [优化、RPC 与源码](./netty-optimize.md)，第一遍抓住启动、接入、读取和调优的主线即可。

## 四、NIO 原生与 Netty 核心概念对照

初学 Netty 时概念较多，把它们和原生 NIO 里的对应物放在一起看，会清晰很多：

| NIO 原生（你得自己手搓的苦力活） | Netty 对应封装 | 核心进化点 |
| --- | --- | --- |
| `Selector` + 死循环线程 | `EventLoop` | 一个线程死绑一个 `Selector` + 任务队列，既管 IO 又管异步任务 |
| `ServerSocketChannel` / `SocketChannel` | `NioServerSocketChannel` / `NioSocketChannel` | 屏蔽了原生 API 的繁琐和平台差异，统一了生命周期与事件回调 |
| `ByteBuffer`（单指针、固定容量） | `ByteBuf` | 读写双指针不用 `flip()`、支持自动扩容、带引用计数和池化内存管理 |
| `while` 循环里手写 `if (isReadable())` | `ChannelPipeline` + Inbound / Outbound Handler | 双向链表责任链模式，把解码、业务、编码拆成独立工序 |
| 自己判断 `read()` 返回值和状态 | `ChannelFuture` + `Promise` | 真正的异步结果容器，支持挂 `Listener` 回调，不用傻等 |
| 自己用 `compact()` 写半包拆包循环 | 各类内置 `*FrameDecoder` 解码器 | 开箱即用处理定长、分隔符、长度字段等多种分帧协议 |
| 自己维护 `boss` / `worker` 线程池 | `NioEventLoopGroup` / `DefaultEventExecutorGroup` | 优雅封装主从 Reactor 模型，IO 线程和耗时业务线程彻底隔离 |
| 手动 `key.attach(buffer)` 攒半包 | `ByteToMessageDecoder` / `LengthFieldBasedFrameDecoder` | 内置累加器（`Cumulator`），自动帮你攒字节、切片、释放内存 |

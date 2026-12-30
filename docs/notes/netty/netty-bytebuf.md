---
title: Netty ByteBuf 笔记
sidebarTitle: Netty ByteBuf
---

# Netty ByteBuf：把 ByteBuffer 那些别扭的地方一个个补齐

用过 JDK 原生 `ByteBuffer` 之后，很容易感受到它的几个不便之处：读写共用一个 `position` 指针，每次切换方向都要 `flip()` 或 `compact()`；容量创建时就写死了，无法自动扩容；堆外内存的释放依赖 GC 和 `Cleaner`，不够可控。

Netty 自己实现的 **`ByteBuf`**（位于 `io.netty.buffer` 包）就是为了把这些问题一次补齐。这篇按「双指针结构 → 池化分配与堆内外选择 → 读写与扩容 → 引用计数与头尾释放机制 → 应用层零拷贝 → 与 `ByteBuffer` 互转」的顺序把它讲清楚。

## 01、ByteBuf 的双指针结构：从此告别 `flip()`！

`ByteBuf` 最讨喜的设计，就是把读写游标彻底分家：**`readerIndex` 管读，`writerIndex` 管写**，把整块连续内存切成清清楚楚的三段：

```text
 +------------------------+------------------------+------------------+
 |      discardable       |       readable         |     writable     |
 |   （已读，可回收区域）  |  （未读，有效数据区）   |   （可继续写）   |
 +------------------------+------------------------+------------------+
 0                   readerIndex              writerIndex         capacity     (≤ maxCapacity)
```

永远满足铁打的大小关系：**`0 <= readerIndex <= writerIndex <= capacity <= maxCapacity`**。

| 常用状态方法 | 含义 |
| --- | --- |
| `capacity()` | 当前已分配容量（不够可以自动扩容） |
| `maxCapacity()` | 最大允许扩容上限（默认 `Integer.MAX_VALUE`） |
| `readerIndex()` / `writerIndex()` | 读指针 / 写指针 |
| `readableBytes()` | 还有多少字节能读（`writerIndex - readerIndex`） |
| `writableBytes()` | 当前容量还剩多少字节能写（`capacity - writerIndex`） |
| `isReadable()` / `isWritable()` | 是否还有可读数据 / 是否还能直接写 |
| `refCnt()` | 当前引用计数（默认 `1`，归 `0` 释放） |

## 02、ByteBuf 从哪儿来：池化分配器与堆内/堆外

获取 `ByteBuf` 主要有两大入口：**`ByteBufAllocator`**（生产主力）和 **`Unpooled`**（非池化工具类）：

```java
ByteBufAllocator alloc = ByteBufAllocator.DEFAULT; // Handler 里通常写 ctx.alloc()

ByteBuf b1 = alloc.buffer();             // 默认：池化 + 直接内存（初始 256，上限 Integer.MAX_VALUE）
ByteBuf b2 = alloc.heapBuffer(1024);     // 池化 + 堆内存（底层 byte[]）
ByteBuf b3 = alloc.directBuffer(1024);   // 池化 + 直接内存（堆外 OS 内存）
ByteBuf b4 = alloc.buffer(16, 64);       // 初始容量 16，最大容量上限 64

ByteBuf b5 = Unpooled.buffer(10);        // 非池化 + 堆内存（测试方便，生产少用）
ByteBuf b6 = Unpooled.wrappedBuffer("hello".getBytes(StandardCharsets.UTF_8)); // 包装共享，不拷贝！
ByteBuf b7 = Unpooled.copiedBuffer("hello", StandardCharsets.UTF_8);           // 拷贝一份独立副本
```

### 这一步登场的分配器类
- **`ByteBufAllocator`**：分配器顶层接口，`DEFAULT` 默认指向 **`PooledByteBufAllocator.DEFAULT`**（池化且优先直接内存，可通过 `-Dio.netty.allocator.type=unpooled` 或 `-Dio.netty.noPreferDirect=true` 修改）。
- **`PooledByteBufAllocator`**：**Netty 池化内存的灵魂**！它借鉴了 **jemalloc** 内存分配思想，预先向 OS 申请大块 **16MB 的 `PoolChunk`**，再切成 **8KB 的 `PoolSubpage`/page** 分级管理，每个线程还配了独立的 **`PoolThreadCache`** 无锁缓存！分配/归还快到飞起，极大压低 GC 压力。
- **`UnpooledByteBufAllocator` / `Unpooled`**：非池化，每次申请都直接新建、用完丢给 GC，适合单元测试或启动期一次性构造静态报文。

### 堆内 `heapBuffer` vs 堆外 `directBuffer`

| 维度 | `heapBuffer`（堆内） | `directBuffer`（堆外，**Netty IO 默认**） |
| --- | --- | --- |
| 底层载体 | JVM 堆内 `byte[]` | 操作系统堆外直接内存 |
| 写 Socket 性能 | 需多一次堆内→堆外拷贝（防 GC 移动地址） | **少一次拷贝，IO 效率更高** |
| 分配/释放成本 | 低 | 高（但 Netty 用**池化**完美抵消了分配成本！） |
| 受什么参数限制 | `-Xmx` | `-XX:MaxDirectMemorySize` |

> **一句话记忆**：Netty 默认选 **`PooledByteBufAllocator` + `directBuffer`**——用**堆外**省拷贝，用**池化**省分配成本和防 GC 抖动，强强联合！

> **别混用**：`Unpooled.wrappedBuffer(bytes)` **共享底层数组**，改原数组会导致 `ByteBuf` 跟着变；想要安全隔离用 `copiedBuffer()`。

## 03、读写操作与自动扩容

```java
ByteBuf buffer = ByteBufAllocator.DEFAULT.buffer(10);
buffer.writeBytes("hello".getBytes(StandardCharsets.UTF_8)); // writerIndex: 0 → 5
buffer.writeInt(1);                                          // writerIndex: 5 → 9

System.out.println((char) buffer.readByte());                // 'h'，readerIndex: 0 → 1
System.out.println(buffer.readInt());                        // 读 4 字节（注意这里只是演示指针推进）
System.out.println(buffer.readableBytes());                  // 4
```

- **相对读写（移动指针）**：`readXxx()` 推进 `readerIndex`，`writeXxx()` 推进 `writerIndex`（返回 `this`，支持链式写）。
- **绝对读写（指针不动）**：`getByte(index)` / `getInt(index)` / `setByte(index, val)`，适合偷看协议头或定点回填长度字段。
- **重置与标记**：
  - `clear()`：`readerIndex = writerIndex = 0`（逻辑清空，不清零底层字节）；
  - `discardReadBytes()`：把未读字节前移以回收已读空间（有 `arraycopy` 开销，**别频繁调**）；
  - `markReaderIndex()` / `resetReaderIndex()`：等价于 `ByteBuffer` 的 `mark()`/`reset()`。

### 自动扩容规则与安全红线

```java
ByteBuf buf = ByteBufAllocator.DEFAULT.buffer(4, 16); // 初始 4，上限 16
buf.writeBytes(new byte[12]);                         // 空间不够自动扩到 16
// buf.writeBytes(new byte[5]);                       // 超过 maxCapacity → IndexOutOfBoundsException！
```

`writeXxx()` 内部调用 `ensureWritable()`：容量不够时默认按翻倍增长（超过 4MB 阈值后改为按 4MB 步进）。**生产安全提示**：接收不可信公网数据时，一定要搭配帧解码器的 `maxFrameLength` 或显式限制 `maxCapacity`，否则黑客一个超大包就能把你扩到 OOM。

## 04、用完必须还：引用计数、`release()` 与头尾兜底源码

因为池化直接内存不受 JVM 堆 GC 自动回收控制，Netty 给 `ByteBuf` 实现了 **`ReferenceCounted`**（引用计数接口）：
- 刚创建时 `refCnt == 1`；
- 调一次 `retain()`，`refCnt + 1`；
- 调一次 `release()`，`refCnt - 1`；
- **当 `refCnt` 减到 `0` 时**，Netty 立刻把内存归还给内存池（或释放堆外内存）！之后谁再敢读写或再 `release()`，当场抛出 **`IllegalReferenceCountException`**。

### 到底谁负责 `release()`？（一张表终结所有困惑）

| 场景 | 谁来释放 |
| --- | --- |
| **入站消息**（继承 `ChannelInboundHandlerAdapter`） | 自己消费完了不再往后传 → **在 `finally` 里手动 `ReferenceCountUtil.release(msg)`** |
| **入站消息**（继承 `SimpleChannelInboundHandler<T>`） | 框架在 `channelRead0()` 的 `finally` 里**自动 `release()`**（如果还要异步留着，必须先 `msg.retain()`！） |
| **出站消息**（调用 `ctx.writeAndFlush(msg)`） | 底层 `ChannelOutboundBuffer` 写完后**Netty 自动释放**！业务千万别再调 `release()` |
| **跨线程传递** | 交接前 `ByteBuf retained = msg.retain()`，接收线程用完在 `finally` 里 `retained.release()`（注意：`ByteBuf` 依然非线程安全，别多线程同时读写！） |

### 底层头尾节点是怎么兜底释放的？
- **`HeadContext`**（出站终点）：`write()` 把消息放进 **`ChannelOutboundBuffer`**，等 `unsafe.flush()` 真正写完或失败后，移除节点并自动释放 `ByteBuf`。
- **`TailContext`**（入站终点）：如果一个入站 `ByteBuf` 一路 `fireChannelRead()` 走到尾巴都没人认领，`TailContext.channelRead()` 会打印警告日志 `Discarded inbound message ...` 并兜底调 `ReferenceCountUtil.release(msg)`。

### 内存泄漏检测神器
线上或压测怀疑有 `ByteBuf` 忘了释放，加上这个 JVM 参数：
```bash
-Dio.netty.leakDetection.level=paranoid
```
（四个级别：`disabled` / `simple` 默认抽样 / `advanced` / `paranoid` 每次分配都记录完整调用栈，性能开销大，**仅在测试或排查期开启**。）控制台就会精准打印出 `LEAK: ByteBuf.release() was not called` 以及 `Created at:` 分配堆栈！

## 05、应用层零拷贝：`slice`、`duplicate`、`CompositeByteBuf`

OS 层的零拷贝（`sendfile` / `FileRegion`）省的是内核态↔用户态拷贝；Netty 应用层的零拷贝省的是 **JVM 内部反复新建 `byte[]` 拼装拆分的 CPU 拷贝**：

### 5.1 `slice()` 与 `retainedSlice()`
```java
ByteBuf buffer = ByteBufAllocator.DEFAULT.buffer();
buffer.writeBytes("head-body-tail".getBytes(StandardCharsets.UTF_8));

// 切出视图：共享底层物理内存，但拥有各自独立的读写指针（从 0 开始）
ByteBuf header = buffer.slice(0, 4); // "head"
ByteBuf body   = buffer.slice(5, 4); // "body"
```
> **大坑预警**：`slice()` **不会给源 `buffer` 增加引用计数**！如果源 `buffer` 被释放了，切片立刻悬空崩溃。跨方法/异步保留切片请用 **`retainedSlice()`**（它会自动 `retain()`，用完记得 `release()` 切片）。

### 5.2 `CompositeByteBuf`（逻辑拼装）
```java
CompositeByteBuf composite = ByteBufAllocator.DEFAULT.compositeBuffer();
ByteBuf header = Unpooled.copiedBuffer("header:", StandardCharsets.UTF_8);
ByteBuf body   = Unpooled.copiedBuffer("body", StandardCharsets.UTF_8);

// 第一个参数 true 表示自动更新 composite 的 writerIndex！不传 true 的话 readableBytes() 还是 0
composite.addComponents(true, header, body);
System.out.println(composite.toString(StandardCharsets.UTF_8)); // "header:body"
composite.release(); // 会一并释放内部所有组件
```

## 06、回头对比 & 互相转换

| 对比项 | JDK `ByteBuffer` | Netty `ByteBuf` |
| --- | --- | --- |
| 指针 | 1 个 `position`，读写共用 | `readerIndex` / `writerIndex` 双指针 |
| 读写切换 | 必须 `flip()` / `clear()` / `compact()` | **不用切换** |
| 动态扩容 | 不支持 | 自动扩容至 `maxCapacity` |
| 内存池化 | 无 | `PooledByteBufAllocator`（jemalloc 思想） |
| 释放机制 | 堆内 GC / 堆外 `Cleaner` | `ReferenceCounted` 引用计数 + 泄漏检测 |

```java
ByteBuffer nioBuf = byteBuf.nioBuffer();             // 共享内容视图（非拷贝）
ByteBuf wrapped   = Unpooled.wrappedBuffer(nioBuf);  // 共享内容包装（非拷贝）
ByteBuf copied    = Unpooled.copiedBuffer("hi", StandardCharsets.UTF_8); // 独立拷贝
```

总结下来，`ByteBuf` 用双指针解决了读写切换的繁琐，用自动扩容解决了定长限制，用池化堆外内存兼顾了 IO 性能与 GC 压力，用引用计数和泄漏检测管住了堆外生命周期，并用 `slice` 和 `CompositeByteBuf` 减少了应用层拷贝。下一篇 [Netty 进阶](./netty-advanced.md) 会进入具体业务场景：黏包半包解码器、自定义协议、聊天室与空闲心跳检测。

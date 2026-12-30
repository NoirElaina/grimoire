---
title: ByteBuffer 核心方法笔记
sidebarTitle: ByteBuffer
---

# ByteBuffer 核心方法：把四个指针彻底玩明白

刚开始写 NIO 代码时，很多人以为最难的是 `Selector`，但真正动手写起来，最容易卡住的往往是 `ByteBuffer`：刚 `put` 进去的数据 `get()` 出来全是 `0`；不小心调了两次 `flip()` 直接抛异常；半包数据还没读完，调了一个 `clear()` 数据就丢了。

这些现象背后没有玄学，根源都在 `ByteBuffer` 内部的四个指针。

`ByteBuffer` 本质上就是一块**固定长度的连续字节内存**，加上 **`mark`、`position`、`limit`、`capacity`** 四个整数游标。不管是网络读写、半包缓存还是文件读写，底层操作的对象都是它。这篇把它的核心方法、JDK 源码、堆内与堆外差异以及半包解析结合起来讲清楚。

先看一眼最核心的读写状态流转图：

```text
写模式（刚 allocate）：position 指向下一个写入位置，limit == capacity
                   flip()  写完切读
          ───────────────────────────▶
    写                                   读
          ◀───────────────────────────
                   clear() 全部丢弃 / compact() 保留未读再接着写
```

## 01、四个指针与一条铁打的不变量

`ByteBuffer` 继承自抽象父类 **`java.nio.Buffer`**，而那四个决定生死的指针就定义在父类 `Buffer` 里：

| 字段 | 含义 | 初始值（刚 `allocate(n)`） |
| --- | --- | --- |
| `capacity` | **总容量**，创建时写死，这辈子不会变 | `n` |
| `limit` | **本次读/写的硬上限**，`position` 绝对不能越过它 | 写模式下等于 `capacity`；`flip()` 后等于刚才写到的 `position` |
| `position` | **当前游标**，指向下一个要读或要写的字节下标 | `0` |
| `mark` | **书签/打点位置**，配合 `reset()` 回退使用 | `-1`（表示还没打过点） |

记住下面这条刻在 `Buffer` 基因里的**铁打不变量**——所有看似玄学的异常，几乎都是某个操作破坏或碰到了这条边界：

```text
0 <= mark <= position <= limit <= capacity
```

### 附赠一个调试神器：打印指针和十六进制内容

刚开始练 `ByteBuffer` 时，光靠脑子想很容易绕晕，直接写个小工具每走一步打印一眼，比死背十遍口诀都管用：

```java
public final class ByteBufferUtil {

    public static void debugAll(ByteBuffer buffer) {
        // duplicate() 复制一份独立的指针视图，共享底层数据，绝不影响原 buffer 的 position/limit
        ByteBuffer dup = buffer.duplicate();
        dup.position(0).limit(dup.capacity());
        StringBuilder hex = new StringBuilder();
        for (int i = 0; i < dup.capacity(); i++) {
            hex.append(String.format("%02x ", dup.get(i)));
        }
        System.out.printf("position: [%d], limit: [%d], capacity: [%d]%n",
                buffer.position(), buffer.limit(), buffer.capacity());
        System.out.println(hex.toString().trim());
    }
}
```

这里顺便认识 **`duplicate()`**：它会创建一个新的 `ByteBuffer` 壳子，拥有自己独立的 `position`、`limit`、`mark`，但**底层字节数组/直接内存和原 buffer 是完全共享的**。用来做调试预览、只读偷看非常安全。

## 02、手把手演练：写进去 → flip 读出来 → compact 留半截接着写

直接上代码，咱们像放慢动作一样盯着每个指针怎么走：

```java
public class TestByteBufferReadWrite {
    public static void main(String[] args) {
        ByteBuffer buffer = ByteBuffer.allocate(10);  // pos=0  lim=10 cap=10
        buffer.put((byte) 'a');                      // pos=1  lim=10
        buffer.put(new byte[]{'b', 'c', 'd', 'e'});  // pos=5  lim=10

        buffer.flip();                               // pos=0  lim=5
        System.out.println((char) buffer.get());     // 输出 a, pos=1
        System.out.println((char) buffer.get());     // 输出 b, pos=2

        buffer.compact();                            // pos=3  lim=10
        buffer.put((byte) 'f');                      // pos=4  lim=10
        buffer.put((byte) 'g');                      // pos=5  lim=10

        buffer.flip();                               // pos=0  lim=5
        while (buffer.hasRemaining()) {
            System.out.print((char) buffer.get());   // 输出 cdefg
        }
    }
}
```

对照下面这张追踪表一步步看，瞬间豁然开朗：

| 步骤 | 执行动作 | `position` | `limit` | 前 5 个字节（十六进制） | 说明 |
| --- | --- | --- | --- | --- | --- |
| 1 | `allocate(10)` | 0 | 10 | `00 00 00 00 00` | 初始写模式 |
| 2 | `put('a')` | 1 | 10 | `61 00 00 00 00` | ASCII `0x61` 就是 `'a'` |
| 3 | `put("bcde")` | 5 | 10 | `61 62 63 64 65` | 批量写入 4 字节，游标前进 4 |
| 4 | `flip()` | 0 | 5 | 同上 | 把 `limit` 锁在写到的末尾 `5`，只让你读有效数据 |
| 5 | `get()` × 2 | 2 | 5 | 同上 | 消费了 `a`、`b`，还剩 `c d e` 没读 |
| 6 | `compact()` | 3 | 10 | `63 64 65 64 65` | 把未读的 `c d e` 挪到开头，游标停在剩余字节数 `3` |
| 7 | `put('f')`、`put('g')` | 5 | 10 | `63 64 65 66 67` | 从下标 3 接着往后写，完美保护了没读完的 `c d e` |
| 8 | `flip()` | 0 | 5 | 同上 | 再切回读模式，一口气读出 `cdefg` |

### 四个常见的易错点

1. **`compact()` 不会把旧数据清零**：第 6 步里数组内容是 `63 64 65 64 65`，末尾残留的 `64 65` 仍在原位，只是被 `position = 3` 逻辑隔离，后续写入会覆盖掉。
2. **`compact()` 之后 `position` 不是 0**：它的值等于剩余未读字节数。因此 `compact()` 之后直接 `put()` 会紧接在未读数据后面；如果要读取剩下的数据，必须先 `flip()`。
3. **写完未 `flip()` 就直接 `get()`**：此时 `position` 还停在写完的末尾，往后读到的都是未写入的 `0x00` 或旧数据。遵循「写完 `flip()`，读完 `clear()` 或 `compact()`」即可避免。
4. **区分三种不同的越界异常**：
   - `BufferOverflowException`：写模式下 `position == limit` 时继续 `put()`；
   - `BufferUnderflowException`：读模式下 `position == limit` 时继续 `get()`（例如连续调两次 `flip()`，第二次会把 `limit` 置为 `0`，紧接着 `get()` 就会触发）；
   - `IndexOutOfBoundsException`：绝对读写 `get(i)` / `put(i, b)` 传入的下标超出了 `[0, limit)` 范围，注意它与前两个异常没有继承关系。

### 来道小题验一下真掌握了没

```java
ByteBuffer b = ByteBuffer.allocate(8);
b.put((byte) 1).put((byte) 2).put((byte) 3);
b.flip();
b.get();
b.mark();
b.get();
b.compact();
```

心里默算 3 秒：执行完 `compact()` 后，`position`、`limit`、`capacity` 各是多少？前 3 个字节是什么？此时调 `reset()` 会怎样？

答案：
- `flip()` 后：`pos=0, lim=3`；
- 第一次 `get()` 读出 `1`：`pos=1`；
- `mark()`：`mark=1`；
- 第二次 `get()` 读出 `2`：`pos=2`；
- `compact()` 把未读的 1 个字节（`3`）拷到下标 `0`：**`pos=1, lim=8, cap=8`**，前 3 个字节是 **`03 02 03`**，同时 **`mark` 被强制清为 `-1`**。此时调 `reset()` 会当场抛出 **`InvalidMarkException`**！

## 03、读模式的花式姿势：get、get(i)、rewind、mark/reset

```java
public class TestByteBufferRead {
    public static void main(String[] args) {
        ByteBuffer buffer = ByteBuffer.allocate(10);
        buffer.put(new byte[]{'a', 'b', 'c', 'd'});
        buffer.flip(); // pos=0  lim=4

        // 1) rewind：从头再读一遍（limit 不变）
        buffer.get(new byte[4]);                 // 读完：pos=4  lim=4
        buffer.rewind();                         // 倒带：pos=0  lim=4
        System.out.println((char) buffer.get()); // a  pos=1

        // 2) mark + reset：先打个书签，回头随时跳回来
        buffer.get();                            // b  pos=2
        buffer.get();                            // c  pos=3
        buffer.mark();                           // 在这里插旗：mark=3
        buffer.get();                            // d  pos=4
        buffer.reset();                          // 跳回旗子处：pos=3
        System.out.println((char) buffer.get()); // d  pos=4

        // 3) get(i)：绝对读，只偷看，游标纹丝不动
        System.out.println((char) buffer.get(0)); // a
        System.out.println(buffer.position());    // 依然是 4
    }
}
```

| 方法 | 干了什么 | 对 `position` 的影响 | 典型业务场景 |
| --- | --- | --- | --- |
| `get()` | 读取当前位置字节 | `+1` | 顺序消费数据 |
| `get(int index)` | 按绝对下标读字节 | **不变** | 在不消费数据的前提下“偷看”协议头长度字段 |
| `rewind()` | 游标归零，像倒磁带一样重新读 | `→ 0` | 同一份数据反复解析或校验 |
| `mark()` | 把当前 `position` 记到 `mark` 里 | 不变 | 解析前试探性地记一下起点 |
| `reset()` | 把 `position` 退回到 `mark` 位置 | `→ mark` | 发现是半包，干脆退回起点等下次数据 |

> **避坑提醒**：`mark()` 打完之后，**只要中间调过 `flip()`、`clear()`、`rewind()`、`compact()` 中的任意一个，`mark` 就会被清空为 `-1`**，再调 `reset()` 直接抛 **`InvalidMarkException`**。

## 04、看一眼 JDK 源码：flip / clear / compact / rewind 到底改了啥

前三者（以及 `mark` / `reset`）都定义在父类 **`java.nio.Buffer`** 里，只有 `compact()` 定义在 **`ByteBuffer`** 的子类里：

| 方法 | `position` | `limit` | `mark` | 底层字节数据 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| `flip()` | `→ 0` | `→ 原 position` | `-1`（清除） | 不动 | 写完数据，准备切读 |
| `clear()` | `→ 0` | `→ capacity` | `-1`（清除） | **不擦除**，逻辑清空 | 所有数据都处理完了，重新开写 |
| `compact()` | `→ 剩余未读字节数` | `→ capacity` | `-1`（清除） | 未读部分往前拷到下标 `0` | 半包场景：留住没读完的，接着往后写 |
| `rewind()` | `→ 0` | 不变 | `-1`（清除） | 不动 | 读模式下从头重读 |

直接翻看 JDK `Buffer` 源码，朴素到你不敢信：

```java
public final Buffer flip() {
    limit = position;
    position = 0;
    mark = -1;
    return this;
}

public final Buffer clear() {
    position = 0;
    limit = capacity;
    mark = -1;
    return this;
}

public final Buffer rewind() {
    position = 0;
    mark = -1;
    return this;
}
```

而 **`compact()`** 在堆内实现 `HeapByteBuffer` 里的等价逻辑，就是一次内存搬家 **`System.arraycopy`**：

```java
int pos = position();
int lim = limit();
int remaining = lim - pos;
System.arraycopy(hb, pos, hb, 0, remaining); // 未读数据全体左移到下标 0
position(remaining);                         // 游标停在剩余数据正后方
limit(capacity());
mark = -1;
```

所以你看得很清楚：**`compact()` 比 `clear()` 多了一次内存拷贝**。如果当前数据已经彻底消化完毕，老老实实用 `clear()` 性能更好；只有明确需要保留半包时才请出 `compact()`。另外，由于 `clear()` 不擦除旧字节，如果这个 buffer 曾用来存过密码或密钥，用完务必手动覆盖或直接丢弃。

## 05、allocate 和 allocateDirect：堆内内存还是堆外直接内存？

创建 `ByteBuffer` 有两个静态工厂方法，背后返回的是两个完全不同的实现类：

```java
System.out.println(ByteBuffer.allocate(16).getClass());       // class java.nio.HeapByteBuffer
System.out.println(ByteBuffer.allocateDirect(16).getClass()); // class java.nio.DirectByteBuffer
```

| 对比维度 | `allocate(n)` → `HeapByteBuffer` | `allocateDirect(n)` → `DirectByteBuffer` |
| --- | --- | --- |
| **物理内存位置** | JVM 堆内存（内部就是一个 `byte[] hb`） | **操作系统堆外直接内存**（由 `Unsafe.allocateMemory` 向 OS 申请） |
| **网络 IO 效率** | 中等（写 Socket 时 JDK 会先拷贝到临时 DirectBuffer） | **高**（少一次堆内→堆外拷贝，零拷贝基石） |
| **为什么堆内要多拷一次？** | **GC 会移动堆内对象地址！** 操作系统内核进行异步/系统调用读数据时，不能拿着一个随时可能飘走的 Java 数组地址去写 | 堆外内存地址固定不动，OS 可以放心直接读写 |
| **分配与释放成本** | 极低（走 JVM 堆分配和年轻代 GC） | **高**（走 OS 分配，且要靠堆内小壳子被 GC 时触发 `Cleaner` 虚引用异步释放） |
| **容量上限参数** | 受 `-Xmx` 控制 | 受 **`-XX:MaxDirectMemorySize`** 控制（不配默认跟堆上限差不多） |
| **常用识别方法** | `isDirect() == false`、`hasArray() == true` | `isDirect() == true`、`hasArray() == false` |

> **使用建议**：不要在每次请求里都调用 `ByteBuffer.allocateDirect()`。堆外内存分配开销大，且释放依赖堆内壳子对象被 GC 回收后触发 `Cleaner`，高并发下很容易导致 `OutOfMemoryError: Direct buffer memory`。使用直接内存时应当长期复用，或者交给 Netty 的池化分配器（`PooledByteBufAllocator`）统一管理。

同时刻牢记 `ByteBuffer` 的两个天生残疾：
1. **不能自动扩容**：创建时多大就多大，写爆直接抛 `BufferOverflowException`，扩容只能自己新建大 Buffer 再拷贝过去；
2. **绝对不是线程安全的**：哪怕调了 `duplicate()` / `slice()` 拆出了独立指针，底层字节依然共享，多线程并发写照样数据错乱。

## 06、字符串与 ByteBuffer 互转：字符集别靠老天保佑

```java
String str = "hello";

// 写法 1：手动 put，返回后是写模式，必须 flip() 才能 decode
ByteBuffer b1 = ByteBuffer.allocate(16);
b1.put(str.getBytes(StandardCharsets.UTF_8));
b1.flip();
String s1 = StandardCharsets.UTF_8.decode(b1).toString();

// 写法 2：Charset.encode() 一步到位，返回的已经是读模式，不用 flip()
ByteBuffer b2 = StandardCharsets.UTF_8.encode(str);
String s2 = StandardCharsets.UTF_8.decode(b2).toString();

// 写法 3：ByteBuffer.wrap(byte[]) 直接包裹字节数组，也是读模式，不用 flip()
ByteBuffer b3 = ByteBuffer.wrap(str.getBytes(StandardCharsets.UTF_8));
String s3 = StandardCharsets.UTF_8.decode(b3).toString();
```

| 写法 | 返回后的状态 | 要不要 `flip()` |
| --- | --- | --- |
| `put(...)` | 写模式（`pos=5, lim=16`） | **要** |
| `StandardCharsets.UTF_8.encode(str)` | 读模式（`pos=0, lim=实际字节数`） | 不要 |
| `ByteBuffer.wrap(bytes)` | 读模式（`pos=0, lim=数组长度`） | 不要 |

这三个细节能帮你避开线上乱码：
- **`StandardCharsets.UTF_8`**（位于 `java.nio.charset` 包）：永远显式指定字符集！千万别偷懒写 `str.getBytes()`，它读的是操作系统默认编码（Windows 常见 GBK，Linux 常见 UTF-8），本地测好好的、上 Linux 立刻变火星文。
- **`decode()` 会消费指针**：它会把 `position` 一路推到 `limit`，所以连续 `decode` 同一个 buffer 两次，第二次拿到的是空串 `""`。
- **`wrap(byte[])` 共享底层数组**：它不是拷贝！你之后改了原 `byte[]` 的内容，`ByteBuffer` 里的内容会跟着一起变。

## 07、真实战场：非阻塞读 + 长度字段半包解析

下面这段代码把前面讲的所有方法全串在了一起，实现了一个经典协议 `[4 字节大端长度][body]` 的非阻塞解析器：

```java
// 协议格式：[4 字节 int 长度][body 字节数据]
ByteBuffer buffer = ByteBuffer.allocate(1024);

void onReadable(SocketChannel channel) throws IOException {
    int n = channel.read(buffer);          // 从当前 position 往后追加写
    if (n < 0) {
        channel.close();                   // 对端正常关闭（FIN）
        return;
    }
    if (n == 0) {
        return;                            // 非阻塞暂时没数据
    }

    buffer.flip();                         // 写 → 读
    while (buffer.remaining() >= 4) {      // 至少得有 4 字节才能读出长度头
        // getInt(index) 是绝对读：偷看长度值，但 position 一动不动！
        int bodyLen = buffer.getInt(buffer.position());
        if (bodyLen < 0 || bodyLen > 1024 - 4) {
            throw new IllegalStateException("非法包长: " + bodyLen);
        }
        if (buffer.remaining() < 4 + bodyLen) {
            break;                         // 典型半包：正文没凑齐，先跳出等下次 read
        }
        buffer.getInt();                   // 确认整包到齐，正式消费 4 字节长度头
        byte[] body = new byte[bodyLen];
        buffer.get(body);                  // 正式消费 body 字节
        handle(body);                      // 交给业务处理
    }
    buffer.compact();                      // 没凑齐的半包挪到开头，切回写模式
}
```

整套流转非常紧凑：`flip()` 切读 → `getInt(index)` 无损查看包长 → 够长就用 `getInt()` + `get(body)` 消费，并用 `while` 循环一次性拆完黏在一起的包 → 不够则 `break` → 最后 `compact()` 保留半包并切回写模式。

Netty 里大名鼎鼎的 **`LengthFieldBasedFrameDecoder`**，干的就是这一模一样的事！

## 08、分散读与集中写：一次系统调用伺候多个 Buffer

`SocketChannel` 和 `FileChannel` 的 `read` / `write` 还重载了接收 `ByteBuffer[]` 数组的版本，底层利用操作系统的 **`readv` / `writev`** 向量化系统调用：

- **Scattering Reads（分散读）**：`channel.read(ByteBuffer[])` 按数组顺序依次填满每个 Buffer（第一个填满才填第二个）；
- **Gathering Writes（集中写）**：`channel.write(ByteBuffer[])` 按数组顺序把每个 Buffer 的 `remaining` 字节连续发出去，**省掉了把多块字节手动拼接成一个大数组的 CPU 拷贝**。

```java
// 分散读：假设 words.txt 里存着 "onetwothree"，按 3 + 3 + 5 拆进三个 Buffer
try (FileChannel channel = new RandomAccessFile("words.txt", "r").getChannel()) {
    ByteBuffer b1 = ByteBuffer.allocate(3);
    ByteBuffer b2 = ByteBuffer.allocate(3);
    ByteBuffer b3 = ByteBuffer.allocate(5);
    channel.read(new ByteBuffer[]{b1, b2, b3});

    b1.flip(); b2.flip(); b3.flip();
    System.out.println(StandardCharsets.UTF_8.decode(b1)); // one
    System.out.println(StandardCharsets.UTF_8.decode(b2)); // two
    System.out.println(StandardCharsets.UTF_8.decode(b3)); // three
}
```

```java
// 集中写：HTTP 响应头和响应体分开装，一次系统调用直接拼着发出去
ByteBuffer header = ByteBuffer.wrap("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n"
        .getBytes(StandardCharsets.UTF_8));
ByteBuffer body = ByteBuffer.wrap("hello".getBytes(StandardCharsets.UTF_8));
channel.write(new ByteBuffer[]{header, body});
```

这里顺便认识 **`RandomAccessFile`**（`java.io` 包）：支持按 `"r"`（只读）或 `"rw"`（读写）模式随机访问文件，可以通过 `getChannel()` 直接拿到对应的 `FileChannel`。

## 09、黏包与半包：ByteBuffer 四种解题思路一览

TCP 是字节流，发送方连发两条消息，接收方可能一口全吞（**黏包**），也可能只啃到半口（**半包**）。常见解法正好对应 Netty 进阶篇的四大解码器（详阅 [Netty 进阶](./netty-advanced.md)）：

| 方案 | 做法 | 代价 |
| --- | --- | --- |
| **短连接** | 每发一条消息就建一次连接、发完断开 | 疯狂三次握手/四次挥手，性能太差 |
| **固定长度** | 每条消息固定 N 字节 | 扩展性差，浪费带宽 |
| **分隔符 / 换行** | 用特殊字符（如 `\n`）划界 | 二进制内容容易撞车，需要转义 |
| **长度字段（主流）** | 协议头带长度，先读长度再按长度取正文 | 最通用，就是第 07 节手写的那套 |

## 10、站在 Netty 视角：为什么 Netty 要抛弃 JDK ByteBuffer？

把 JDK `ByteBuffer` 和 Netty 自研的 **`ByteBuf`** 放在一起，你一眼就能明白 Netty 为啥要另起炉灶：

| 对比项 | JDK `ByteBuffer` | Netty `ByteBuf` |
| --- | --- | --- |
| **指针设计** | 读写共用**一个** `position` | **`readerIndex` 和 `writerIndex` 读写双指针** |
| **切换读写** | 动不动就要 `flip()` / `clear()` / `compact()` | **完全不用切换**，读归读、写归写，互不干扰 |
| **容量扩张** | 定长，写爆直接抛异常 | 支持自动扩容（按翻倍/阈值增长） |
| **内存管理与释放** | 堆外靠 GC + `Cleaner`，容易延迟释放 OOM | 引用计数（`ReferenceCounted`）+ 池化复用 + 泄漏检测 |

如果老接口必须传 JDK `ByteBuffer`，桥接也特别简单：`Unpooled.wrappedBuffer(byteBuffer)` 包装成 `ByteBuf`，或者 `byteBuf.nioBuffer()` 导出视图。详细见 [Netty ByteBuf](./netty-bytebuf.md)。

`ByteBuffer` 的方法并不算多，关键不在于死记 API，而在于每执行一行代码时，心里清楚 `position`、`limit`、`mark`、`capacity` 四个值停在什么位置。掌握了这套状态流转，再去读 [Netty ByteBuf](./netty-bytebuf.md) 会立刻明白 Netty 为什么要改成双指针和引用计数；也可以继续看 [阻塞/非阻塞与 Selector 实战](./nio-selector.md) 把服务端循环完整跑通。

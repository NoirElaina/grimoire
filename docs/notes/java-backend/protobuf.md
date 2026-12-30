---
title: Protobuf 使用笔记
sidebarTitle: Protobuf
---

# Protobuf 使用笔记

JSON 胜在人眼可读、前端友好，但在高频内部 RPC（如 [gRPC](./grpc.md)）或自定义二进制网关协议（如 [Netty](./netty.md)）里，JSON 每一条报文都要重复携带冗长的字段名字符串，解析时还要频繁做字符扫描、反射和临时对象分配。Protocol Buffers（Protobuf）通过**预编译的 `.proto` 契约**把字段名彻底剥离出网络载荷，在线路上只传紧凑的字段编号和二进制编码，体积通常只有同类 JSON 的 1/3 到 1/5，编解码速度更是快出一个数量级。

## 工程集成与契约模块组织

在现代 Java / Maven 项目里，推荐使用 `io.github.ascopes:protobuf-maven-plugin`（如 `5.1.13`）在编译期自动从 `.proto` 生成 Java 消息类与 gRPC Stub，不再需要手动在开发机上全局安装 `protoc` 二进制：

```xml
<plugin>
  <groupId>io.github.ascopes</groupId>
  <artifactId>protobuf-maven-plugin</artifactId>
  <version>5.1.13</version>
  <configuration>
    <protocVersion>4.29.3</protocVersion>
    <binaryMavenPlugins>
      <binaryMavenPlugin>
        <groupId>io.grpc</groupId>
        <artifactId>protoc-gen-grpc-java</artifactId>
        <version>1.77.1</version>
        <!-- Spring Boot 3+ / JDK 17+ 环境避开老旧 javax.annotation.Generated -->
        <options>@generated=omit</options>
      </binaryMavenPlugin>
    </binaryMavenPlugins>
  </configuration>
  <executions>
    <execution>
      <goals>
        <goal>generate</goal>
      </goals>
    </execution>
  </executions>
</plugin>
```

注意 `<options>@generated=omit</options>` 这个细节：老版本 `protoc-gen-grpc-java` 生成的代码默认会带 `@javax.annotation.Generated`，在 JDK 17+ / Jakarta EE 项目里如果没额外引入兼容包就会直接编译报错，省略或切换为 Jakarta 注解可以一步到位解决。

在多模块项目（例如 IM 网关与逻辑服务拆分）中，一定要把所有 `.proto` 文件集中收口到一个独立的契约模块（如 `im-common` 或 `api-contract`），并遵循以下结构约定：

<NoteTree :nodes="[
  {
    name: 'im-common/src/main/proto/',
    tag: '唯一契约真源',
    note: '所有上下游服务只依赖此模块，保持单向 import，严禁循环引用',
    children: [
      { name: 'common/error.proto', tag: '公共基础类型', note: '定义通用错误码、分页、时间戳等底层结构，不依赖任何业务 proto' },
      { name: 'im/message.proto', tag: '领域消息体', note: '单向 import common/error.proto，声明 java_multiple_files = true' },
      { name: 'im/logic_service.proto', tag: 'RPC 服务契约', note: '定义 ImLogicService 接口与 Req/Resp，供 gRPC 双端共同编译' }
    ]
  }
]" />

每个 `.proto` 文件头部建议固定写齐三个 Java 生成选项：

```protobuf
syntax = "proto3";
package im.v1;

option java_multiple_files = true;               // 每个 message/enum 生成独立 .java 文件，避免巨型外部类
option java_package = "com.example.im.proto.v1"; // 生成类的 Java 包名
option java_outer_classname = "ImMessageProto";  // 文件描述符外层类名，勿与内部 message 同名
```

## 底层 Wire Format：为什么体积小、解析快

理解 Protobuf 的线路编码（Wire Format），才能真正明白为什么某些字段类型和编号设计直接影响性能与兼容性。Protobuf 序列化后的字节流本质上是一连串 **`Tag + [Length] + Value`** 键值对，根本不存字段名：

<NoteFlow :steps="[
  { title: '计算字段 Tag', tag: '(field_number << 3) | wire_type', desc: '高 bit 存字段编号，低 3 bit 存 Wire Type，整体再做 Varint 编码。' },
  { title: '写入载荷 Value', tag: '按 Wire Type 分发', desc: 'VARINT(0) 变长整数、I64(1) 定长 8 字节、LEN(2) 长度前缀字节流、I32(5) 定长 4 字节。' },
  { title: '跳过未知字段', tag: '向后兼容基础', desc: '老版本解析器遇到不认识的 field_number 时，仅凭低 3 位 wire_type 就知道该跳过多少字节，不会解析崩溃。' }
]" />

基于这套编码规则，有五个实战中必须记住的底层细节：

1. **编号 `1 ~ 15` 留给最高频字段**：因为 `Tag` 低 3 位被 `wire_type` 占掉，剩下的 4 个有效位刚好能用 **1 个字节**编码 `1 ~ 15` 的编号；`16 ~ 2047` 需要占 2 个字节。另外 `19000 ~ 19999` 是 Protobuf 编译器保留区间，不能使用。
2. **负数慎用 `int32` / `int64`，改用 `sint32` / `sint64`**：标准的 `int32` 采用补码再做 Varint 编码，哪怕只是 `-1`，也会被符号扩展成 64 位负数，在网络上白白占满 **10 个字节**！而 `sint32` / `sint64` 先做 **ZigZag 编码**（把 `-1` 映成 `1`，`1` 映成 `2`，`-2` 映成 `3`），绝对值小的负数只需 1 字节。
3. **大随机数和哈希值用 `fixed32` / `fixed64`**：雪花算法 ID、时间戳或随机散列值的高位往往非零，走 Varint 反而会膨胀到 9~10 字节；直接用定长 4/8 字节的 `fixed32`/`fixed64` 更省空间，还省去了变长解码的位运算开销。
4. **`repeated` 标量默认开启 Packed 编码**：在 proto3 里，`repeated int64 user_ids` 会自动打包成单个 `LEN` 块连续存放，只写一次 `Tag`，比每个元素都重复写 `Tag` 省下大量字节。
5. **序列化结果不保证字节级确定性**：Protobuf 允许字段乱序出现、未知字段保留、Map 迭代无序，因此**绝不能直接拿 `msg.toByteArray()` 的 MD5/SHA256 当业务幂等键或数字签名原文**。

## Proto3 字段存在性、`oneof`、`map` 与枚举陷阱

Proto3 为了极致精简，早期去掉了标量字段的显式存在性（Field Presence）——也就是说，一个 `int32 count = 1;` 无论是调用方根本没传，还是显式传了 `0`，在线路上都不发字节，接收方读到的都是默认值 `0`。这在做“局部更新（PATCH）”接口时非常致命（分不清用户是想把字段清零还是不想改这个字段）。

现代 Protobuf（3.15+）提供了三种标准解法：

- **`optional` 关键字（推荐）**：给标量加上 `optional int32 retry_count = 2;`，编译器会生成 `hasRetryCount()` 方法，完美区分“未设置”和“显式设为 0”。
- **Well-Known Wrappers**：如 `google.protobuf.Int32Value`、`StringValue`，本质是嵌套了一层单字段 message（message 类型天生带 `hasXxx()`），但会多一层对象包装和字节开销。
- **`oneof` 联合体**：多个互斥载荷共用内存，同一时刻最多只有一个字段生效。生成类里会提供 `getPayloadCase()` 枚举供 `switch` 分支判断，非常适合 IM 消息里的文本/图片/语音多态载荷。

对于 `map<K, V>`，底层等价于 `repeated MapFieldEntry`，键 `K` 只能是整数或 `string`（不能是浮点、`bytes` 或枚举），值 `V` 不能再嵌套 `map` 或 `repeated`。

枚举（`enum`）有三条必须死守的纪律：

- **0 值必须是哨兵值**：按照规范命名为 `ORDER_STATUS_UNSPECIFIED = 0`，避免未赋值的字段意外落到某个真实业务状态（比如“已支付”）。
- **枚举值加类型前缀**：Protobuf 的枚举值遵循 C++ 作用域规则（同级 package 内共享命名空间），两个不同枚举里如果都写 `UNKNOWN = 0` 会直接编译冲突，统一写成 `MSG_TYPE_UNKNOWN = 0` 和 `ACK_STATUS_UNKNOWN = 0` 就能彻底根治。
- **不要直接把 Protobuf 枚举编号持久化到数据库**：Proto3 采用开放枚举（Open Enum），遇到新版本发来的未知编号时，Java 会将其映射为 `UNRECOGNIZED` 并保留原始数字；但数据库字段应使用独立稳定的领域枚举码，防止外部协议调整意外破坏存量数据含义。

## 契约演进的兼容性矩阵与 `reserved`

微服务灰度发布期间，新老版本节点必然同时在线。修改 `.proto` 时，只要守住“编号即身份”的原则，就能做到无感兼容：

| 变更操作 | 兼容性 | 说明与避坑要点 |
| --- | --- | --- |
| 新增可选字段（新编号） | 完全兼容 | 老版本自动忽略未知字段，新版本读老数据时取默认值 |
| 重命名字段名（编号不变） | 二进制兼容 | 线路上不传字段名，但会破坏 ProtoJSON 映射和代码调用方 |
| 删除废弃字段 | 需配合 `reserved` | 删除后必须立即用 `reserved 4, 8 to 10;` 和 `reserved "old_field";` 占坑，防止后人复用旧编号导致反序列化错乱 |
| 修改字段编号或改变 Wire Type | **破坏性变更** | 例如把 `int32` 改成 `string`（VARINT -> LEN）会直接导致解析报错或数据静默损坏 |
| 把普通字段挪进/挪出 `oneof` | **破坏性变更** | 容易引起序列化存在性语义变化和旧版本读取丢失 |

在团队协作中，强烈建议在 CI 流水线里接入 **`buf breaking`**，每次提 PR 自动拿当前分支的 `.proto` 与主干基线做二进制兼容性比对，把破坏性修改直接拦截在合并之前。

## Java 运行时特性与 ProtoJSON 差异

Protobuf 生成的 Java 消息对象是**完全不可变（Immutable）**且线程安全的，可以放心在多线程之间共享或直接放进本地缓存；需要基于现有对象微调个别字段时，调用 `msg.toBuilder().setStatus(...).build()` 即可。传输二进制字节数组时，Protobuf 使用自研的不可变容器 `ByteString`，尽量用 `ByteString.copyFrom(...)` 或只读视图减少无谓的 `byte[]` 拷贝。

如果解析来自不可信外部网络的 Protobuf 字节流，务必注意防御超大嵌套或畸形大包：默认 `CodedInputStream` 有消息体积与递归深度上限（默认 64MB / 深度 100），可以通过 `CodedInputStream.newInstance(bytes)` 配合 `setSizeLimit(...)` 和 `setRecursionLimit(...)` 收紧安全边界。

当调试或网关转换需要用 `JsonFormat.printer()` 把 Protobuf 转成 JSON 时，留意它与普通 Jackson 的三个差异：字段名默认从 `snake_case` 转成 `camelCase`；`int64` / `uint64` 默认输出为 JSON 字符串（防止浏览器 JavaScript 的 IEEE-754 53 位精度丢失）；未设置的默认零值字段默认不输出（需要全量展示时需显式开启 `.includingDefaultValueFields()`）。

最后，Protobuf 同样不是万能钥匙：如果接口需要直接给前端浏览器调试、给不愿接入 IDL 工具链的外部客户调用，或者文档结构本身高度动态（schema-less），直接用 JSON 会更顺手；而在内部高并发 RPC、IM 协议帧和跨语言数据契约里，Protobuf 依然是最稳妥的底座。

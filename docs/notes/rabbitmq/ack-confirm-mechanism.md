---
title: RabbitMQ ACK 确认机制
sidebarTitle: ACK 确认机制
---

# RabbitMQ ACK 确认机制

聊 RabbitMQ 的消息确认时，必须先把协议链路两端的两套机制彻底分开——它们的通信方向、AMQP 协议帧、使用的 Java 类以及解决的问题完全不同：

| 机制 | 通信方向 | 底层 AMQP 帧 | 负责的 Java 类 / 接口 | 回答的核心问题 |
| :--- | :--- | :--- | :--- | :--- |
| **Publisher Confirm** | Broker → Producer | `confirm.select` + `basic.ack/nack` | `RabbitTemplate`、`ConfirmCallback`、`CorrelationData` | 消息到底有没有安全交给 Broker 接管？ |
| **Consumer ACK** | Consumer → Broker | `basic.ack` / `basic.nack` / `basic.reject` | `com.rabbitmq.client.Channel`、`MessageProperties` | 消费者到底有没有跑完业务，队列能不能删消息？ |

<NoteFlow :steps="[
  { title: '1. Producer 通过 Channel 发布消息', desc: '信道开启 confirm 模式后，每发一条消息客户端会分配一个递增的 publishSeqNo，并把业务 CorrelationData 存入本地 PendingConfirm 映射表。' },
  { title: '2. Broker 落盘后回传 Publisher Confirm', tag: '生产端确认', desc: '若消息发往持久化队列（durable + persistent），Broker 会在消息真正写入磁盘（或 Quorum 队列多数派落盘）后回传 ack=true；若无法路由且 mandatory=true，会先发 basic.return 再发 confirm ack。' },
  { title: '3. Broker 按 QoS 推送给 Consumer', desc: 'Queue 把消息放入 Unacked 集合并附带本信道递增的 deliveryTag，推给消费者本地缓冲队列，此时 Broker 绝不删除消息。' },
  { title: '4. Consumer 业务提交后回传 Consumer ACK', tag: '消费端确认', desc: '业务事务彻底 COMMIT 后，消费线程调用 channel.basicAck(...)，Broker 收到后才真正从队列移除消息。若消费端断连未 ACK，Broker 立即把所有 Unacked 消息重新放回 Ready 队列。' }
]" />

## Consumer ACK 底层原理与三种模式

RabbitMQ 的队列进程（Erlang 进程）内部维护着两份核心数据结构：待投递的 `Ready` 队列，以及按 `Channel` 维度索引的 `Unacked` 映射表。一旦某条消费端 TCP 连接断开、心跳超时或 `Channel` 关闭，Broker 会立刻把该 `Channel` 对应的所有 `Unacked` 消息重新标为 `redelivered = true` 放回队列——**这就是可靠消费“不丢消息”的物理基础，也是“重复消费”最主要的来源。**

Spring AMQP 提供了三种 `AcknowledgeMode` 枚举值，别把名字看混了：

| `AcknowledgeMode` | 底层协议行为 | 风险与适用场景 |
| :--- | :--- | :--- |
| **`NONE`（协议原生自动 ACK）** | 订阅队列时发送 `basic.consume(noAck=true)`，Broker 只要把消息塞进 TCP 缓冲区发出就立刻删除 | 消费者刚收到还没写库就宕机，消息永久丢失；**仅限允许丢失的日志/指标** |
| **`AUTO`（Spring 容器托管确认）** | 订阅时依然是 `noAck=false`！区别在于由 `SimpleMessageListenerContainer` 代劳：方法正常返回容器发 `basicAck`，抛异常容器发 `basicReject` | 容易被误以为是原生自动 ACK；适合逻辑简单、无细粒度异常分流的常规业务 |
| **`MANUAL`（业务手动确认）** | 订阅时 `noAck=false`，容器不管 ACK，由业务代码拿到 `Channel` 显式调用 `basicAck` / `basicNack` / `basicReject` | **核心交易首选**，精准控制“事务提交后再 ACK”以及“重复消息直接 ACK、异常进 DLQ” |

### 吃透 `Channel` 三个确认方法与核心参数

原生接口 `com.rabbitmq.client.Channel` 暴露了三个核心确认方法：
- `basicAck(long deliveryTag, boolean multiple)`：正常确认，通知 Broker 删除消息。
- `basicNack(long deliveryTag, boolean multiple, boolean requeue)`：否定确认（RabbitMQ 对 AMQP 0-9-1 的扩展），支持批量和决定是否重入队。
- `basicReject(long deliveryTag, boolean requeue)`：标准 AMQP 协议的否定确认，功能同 `basicNack` 但**只能拒单条**（没有 `multiple` 参数）。

三个关键参数的底层语义务必记死：
1. **`deliveryTag`（投递序号）**：通过 `message.getMessageProperties().getDeliveryTag()` 获取。它是**单个 `Channel` 内部从 1 开始单调递增的 64 位整数**，仅在当前信道存活期内有效。重连、换信道、消息重投都会拿到全新的 `deliveryTag`，**绝对不能拿它当业务幂等键**——幂等键必须来自生产者写入的稳定 `eventId`。
2. **`multiple`（是否批量）**：传 `false` 只确认当前这一条；传 `true` 会把当前 Channel 上所有 `<= deliveryTag` 的未确认消息一次性全确认。业务开发几乎一律传 `false`，防止并发或异步场景下把前面还没跑完的消息误确认掉。
3. **`requeue`（是否重回原队列）**：传 `true` 会把消息立刻塞回原队列头部。如果业务代码存在必现异常（如 NPE、JSON 解析失败），消息会陷入“拿出来 → 报错 → 塞回队头 → 毫秒内立刻又拿到”的**无限重投死循环（毒丸消息）**，瞬间打满 CPU 和磁盘日志。核心业务应传 `false`，让 Broker 按原队列的 `x-dead-letter-exchange` 把消息送进延迟重试队列或 DLQ。

## 为什么 `@RabbitListener` 上不能同时加 `@Transactional`？

这是最容易酿成丢消息事故的隐藏陷阱：

```java
// 错误示范：basicAck 发出时，外层 AOP 代理的数据库事务还没 COMMIT！
@RabbitListener(queues = RabbitMqConfig.ORDER_CREATED_QUEUE, ackMode = "MANUAL")
@Transactional(rollbackFor = Exception.class)
public void onMessage(OrderCreatedEvent event, Channel channel, Message message) throws IOException {
    orderService.handle(event);
    channel.basicAck(message.getMessageProperties().getDeliveryTag(), false);
}
```

原因在于 Spring 的 `@Transactional` 是通过动态代理包裹在目标方法外层的——数据库真正的 `COMMIT` 发生在 `onMessage()` 返回之后。如果 `onMessage()` 内部已经发了 `basicAck`，紧接着退出方法提交事务时触发数据库死锁、唯一键冲突或连接断开回滚，Broker 那边早已把消息删了，这条业务就静悄悄丢了。

**标准分层解法**：Listener 类不加 `@Transactional`，只负责协议边界；把事务和幂等封装在独立的 `@Service` 里。当 Service 方法正常返回时，数据库事务已 100% `COMMIT`，Listener 再调 `basicAck`：

```java
@RabbitListener(queues = RabbitMqConfig.ORDER_CREATED_QUEUE, ackMode = "MANUAL")
public void onMessage(OrderCreatedEvent event, Channel channel, Message message) throws IOException {
    long deliveryTag = message.getMessageProperties().getDeliveryTag();
    try {
        orderEventService.handle(event);       // 内部 @Transactional 提交完成后才返回
        channel.basicAck(deliveryTag, false);
    } catch (DuplicateMessageException exception) {
        // 重复消息说明之前已经处理过，直接 ACK 消掉，绝不 NACK 制造噪声
        channel.basicAck(deliveryTag, false);
    } catch (Exception exception) {
        channel.basicNack(deliveryTag, false, false);
    }
}
```

## `prefetch`（AMQP QoS）的流量控制原理

RabbitMQ 默认是 **Push（推模式）**。如果不设 `prefetch`，Broker 会把队列里的消息像洪水一样一口气全推给第一个连上来的消费者，撑爆 JVM 堆内存，导致其他后启动的消费者无活可干。

通过 `spring.rabbitmq.listener.simple.prefetch: 10`（底层发 `basic.qos(10)` 帧），Broker 会为该消费者维护一个**滑动窗口**：未确认消息达到 10 条就暂停推送，每收到一条 `basicAck` 释放一个名额再补发一条。
- **涉及 DB 事务 / 外部接口慢消费**：`prefetch` 设小（`1`~`10`），实现更公平的负载均衡（谁干得快谁多拿），且进程重启时重投范围小。
- **纯内存轻量快消费**：可适当调大（`20`~`50`），减少网络往返空等，拉高吞吐。

## Publisher Confirm 与 Mandatory Return 的底层配合

生产端配置 `publisher-confirm-type: correlated`、`publisher-returns: true`、`template.mandatory: true` 后，两条异步回调各司其职：
- **`ConfirmCallback`**（`ack=true/false`）：确认消息是否被 Broker 接管（`ack=false` 或超时未回执必须记录失败并由 Outbox 退避重发）。
- **`ReturnsCallback`**：当 Exchange 存在但没有匹配到任何 Queue 时触发（`replyText = NO_ROUTE`）。底层时序上 Broker **先回 `basic.return`，再回 `basic.ack`**，所以只看 Confirm 成功并不代表消息进了队列。

## 高频误区速查

| 常见误区 | 正确认知 |
| :--- | :--- |
| 把 ACK 当成业务成功 | ACK 只代表通知 Broker 删消息，业务成功以数据库事务提交为准 |
| 先 ACK 后写库 | 写库异常后消息不再重投，典型丢消息写法 |
| 重复消息继续 `basicNack` | 重复消息代表已生效，必须直接 `basicAck` |
| 用 `deliveryTag` 做幂等键 | `deliveryTag` 随 Channel 和重投变化，必须用业务 `eventId` |
| 配了 Manual ACK 就不做幂等 | ACK 无法消灭“事务已提交、发 ACK 前宕机”的重投窗口，业务幂等永远是最后底线 |

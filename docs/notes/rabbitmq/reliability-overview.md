---
title: MQ 可靠性总览
sidebarTitle: MQ 可靠性
---

# MQ 可靠性总览

消息可靠性不是某一个开关，而是覆盖 **业务数据库 → 生产者 → Exchange → Queue → 消费者 → 下游存储** 的全链路防御工程。只要其中任意一环裸奔，整条链路就会出现丢消息、幽灵消息或重复资损。

## 端到端链路与各段失效点

| 链路位置 | 典型故障 | 对应防线 |
| :--- | :--- | :--- |
| 本地数据库事务 | 订单回滚了，但 MQ 消息已发出；或提交后应用秒崩没来得及发 | `afterCommit` / **Outbox 本地消息表** |
| Producer → Broker | 网络断连或 Broker 拒收，生产者以为发成功了 | **Publisher Confirm**（`correlated`） |
| Exchange → Queue | 交换机不存在或 Routing Key 拼错，消息静默丢失 | `mandatory = true` + **`ReturnsCallback`** |
| Broker Queue 存储 | 非持久化队列/消息在 Broker 重启后全部清空 | `durable` 交换机/队列 + `PERSISTENT` 消息 + **Quorum Queue** |
| Consumer 消费 | 业务未跑完宕机丢消息，或异常后无限 `requeue` 打爆集群 | **Manual ACK** + 有限次延迟重试 + **DLQ** |
| 业务落库 | Confirm 丢失重发、ACK 前宕机重投，导致重复扣款/发券 | **业务幂等**（唯一约束 / 消费日志 / 状态机） |

## 三种投递语义：为什么工程上追求“至少一次 + 幂等”

- **At-Most-Once（最多一次）**：消息可能丢，绝不重复。典型代表是原生自动 ACK（刚推给消费者就删，没写库就宕机）。只适合允许少量丢失的日志与监控指标，严禁用于订单和资金。
- **At-Least-Once（至少一次）**：消息尽量不丢，但允许重复。通过 Publisher Confirm + 持久化 + Manual ACK 实现，是 RabbitMQ 可靠业务的标准基线。
- **Effectively-Once（业务上的恰好一次）**：物理网络上几乎不可能做到绝对“只发一次、只收一次”。工程里的正解是用 **MQ 层的至少一次 + 业务层的严格幂等**，让同一个 `orderId` 只能取消一次、同一个 `paymentNo` 只能入账一次、同一个 `(messageId, consumerName)` 只能成功消费一次，对外呈现“恰好生效一次”的最终效果。

::: tip 一个反直觉但关键的结论
**可靠性越强，越容易产生重复消息。** 因为一旦出现超时或网络中断，系统宁可重发/重投也不敢冒险丢消息。所以生产者可靠性与消费者幂等永远是成对出现的。
:::

## 五道核心防线串讲

<NoteFlow :steps="[
  { title: '防线一：本地事务与消息发送一致', desc: '轻量场景用 afterCommit 避免事务回滚仍发消息；核心交易用 Outbox 本地消息表，把业务写入和事件记录放进同一个本地事务，彻底消灭“提交后发 MQ 前应用宕机”的断点。' },
  { title: '防线二：Publisher Confirm 确认到达 Broker', desc: '调完 convertAndSend 绝不代表 Broker 收到。必须等 Broker 回传 confirm ack=true 才算交接成功；ack=false 或超时由 Outbox 退避重发。' },
  { title: '防线三：Mandatory Return 确认进入队列', desc: 'Confirm 只管到 Exchange，不管有没有匹配的 Queue。开启 mandatory=true 并监听 ReturnsCallback，一旦收到 NO_ROUTE 立刻告警排查拓扑，不要盲目重试。' },
  { title: '防线四：Broker 持久化三件套与高可用', desc: '配齐 durable exchange + durable queue + PERSISTENT message。核心集群优先采用基于 Raft 共识的 Quorum Queue（仲裁队列），配合磁盘/内存水位告警。' },
  { title: '防线五：消费者事务提交后再 Manual ACK', desc: '严禁先 ACK 后写库。正确顺序是：收到消息 -> 本地事务（幂等判断 + 业务落库）-> 提交成功 -> basicAck；重复消息直接 ACK，可恢复失败进延迟重试，不可恢复失败进 DLQ。' }
]" />

### Broker 侧持久化三件套代码核对

虽然 Spring AMQP 发送普通消息时默认就是 `PERSISTENT`，核心链路仍建议显式声明清楚，不靠猜：

```java
@Bean
public DirectExchange orderExchange() {
    return new DirectExchange("flashmart.order.exchange", true, false); // durable = true
}

@Bean
public Queue orderCreatedQueue() {
    return QueueBuilder.durable("flashmart.order.created.queue").build();
}

rabbitTemplate.convertAndSend(exchange, routingKey, event, message -> {
    message.getMessageProperties().setMessageId(event.eventId());
    message.getMessageProperties().setDeliveryMode(MessageDeliveryMode.PERSISTENT);
    return message;
});
```

## 按业务重要度做可靠性分级

不要给站内信通知也套上全套 Outbox + Quorum Queue + 定时对账，过度设计只会拖慢迭代、放大运维成本。按三级治理最务实：

| 级别 | 典型业务 | 推荐配置组合 |
| :--- | :--- | :--- |
| **L1 普通通知类** | 站内信、刷新非核心缓存、普通行为日志 | Publisher Confirm 可选；Consumer Auto/Manual 按需；允许少量丢弃 |
| **L2 常规业务事件** | 订单创建、支付通知、库存同步、发优惠券 | `afterCommit` + Publisher Confirm + Mandatory Return + Manual ACK + DLQ + 消费幂等 |
| **L3 核心交易资金类** | 支付回调入账、退款、资金清结算流水 | **Outbox** + Publisher Confirm + Mandatory Return + **Quorum Queue** + Manual ACK + 消费日志 + 业务唯一约束 + DLQ + **兜底扫描与对账补偿** |

## 一条完整的订单创建可靠链路

<NoteTree :nodes="[
  {
    name: '1. 订单本地事务',
    note: '原子写入 orders、order_items、扣减库存，同时插入 message_outbox(eventId, payload, NEW) 并提交'
  },
  {
    name: '2. Outbox 异步发送器',
    note: '定时扫描 NEW / RETRY 记录发往 RabbitMQ，等待 Publisher Confirm',
    children: [
      { name: 'confirm ack = true', note: '更新状态为 SENT' },
      { name: 'confirm ack = false / 超时', note: '更新状态为 RETRY，等待退避重发（复用同一 eventId）' },
      { name: 'return callback (NO_ROUTE)', note: '标记 ROUTE_FAILED 并立即告警，排查绑定关系' }
    ]
  },
  {
    name: '3. Broker 持久化存储',
    note: 'durable exchange + durable/quorum queue + PERSISTENT message'
  },
  {
    name: '4. 消费者安全落地',
    note: 'Manual ACK + 消费日志表/业务唯一约束 + 本地事务提交后 basicAck；失败进入延迟重试或 DLQ，并监控 ready/unacked/dead-letter'
  }
]" />

## 消息“凭空消失”时的 15 步排查法

发现下游没收到消息，不要只盯着消费者代码，顺着链路逐段排：
1. 业务数据库事务到底有没有提交成功？
2. 是否在事务提交前发了 MQ（或提交后发 MQ 时应用崩溃）？
3. 生产者是否开启了 `publisher-confirm-type: correlated`？是否收到 `confirm ack`？
4. 是否开启了 `mandatory` 并触发了 `ReturnsCallback`？
5. Exchange、Routing Key、Binding 名称是否完全匹配？
6. Queue 是否 `durable`？消息是否 `PERSISTENT`？Broker 期间是否重启过？
7. 队列的 `Ready` 和 `Unacked` 指标是否异常？
8. 消费者 ACK 模式是什么？是否存在“先 ACK 后写库”？
9. 消费失败是否误用 `requeue=true` 无限循环，或已经掉进了死信队列（DLQ）？
10. 是否被消费端幂等逻辑误判成重复消息直接忽略并 ACK 掉了？

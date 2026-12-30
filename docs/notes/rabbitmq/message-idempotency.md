---
title: MQ 消费幂等
sidebarTitle: MQ 幂等
---

# MQ 消费幂等

先纠正一个高频误区：**从来没有“MQ 保证不重复消费”这回事。**

只要系统里存在网络抖动、进程崩溃、Confirm 超时重试和消费端断连重投，消息中间件就不可能在物理上承诺“永远只投递一次”。RabbitMQ 生产链路追求的是 **At-Least-Once（至少一次投递）**：Broker 负责尽量不丢消息，消费者负责把重复投递安全吃掉，数据库负责守住最终一致性底线。

> 核心认知：**MQ 重复投递不是异常，业务没有幂等保护才是异常。**

## 重复消息从哪来？以及幂等的三个维度

以下任何一环发生抖动，同一条业务消息都会再次出现在消费者手里：
- 生产者发完消息没收到 Publisher Confirm（网络丢包），触发重试重发。
- 本地事务提交后应用崩溃，Outbox 定时补偿任务重新投递。
- 消费者写库成功了，但在调用 `basicAck` 前进程宕机或连接断开，Broker 重新投递。
- 误用了 `basicNack(..., requeue = true)`，或者人工从 DLQ/重试队列重放旧消息。

动手写幂等前，先明确要锁住的维度：

| 幂等维度 | 语义 | 典型场景 |
| :--- | :--- | :--- |
| **按消息维度** | 同一个 `eventId` / `messageId` 只能生效一次 | 发优惠券、记积分流水、扣库存流水 |
| **按业务状态维度** | 同一个业务单据只能向目标状态流转一次 | 订单超时关闭（`WAITING_PAY -> CLOSED`）、支付成功（`UNPAID -> PAID`）、发货（`PAID -> SHIPPED`） |
| **按消费者维度** | 同一条事件被多个不同消费者订阅时，**各自独立幂等** | `OrderCreatedEvent` 同时被发券、审计、站内信订阅，唯一键必须是 `(message_id, consumer_name)` |

### 稳定 `eventId` 的生成原则

幂等键必须由**生产者创建业务事件时生成一次并固化**，无论重试发多少次都保持不变，同时塞进 AMQP 的 `messageId` 属性里：

```java
OrderCreatedEvent event = new OrderCreatedEvent(
    UUID.randomUUID().toString(),
    order.getId(),
    order.getOrderNo(),
    userId,
    LocalDateTime.now()
);

rabbitTemplate.convertAndSend(
    RabbitMqConfig.ORDER_EXCHANGE,
    RabbitMqConfig.ORDER_CREATED_ROUTING_KEY,
    event,
    message -> {
        message.getMessageProperties().setMessageId(event.eventId());
        return message;
    }
);
```

两条红线：绝不能拿 `deliveryTag` 当幂等键（它只在当前 Channel 内有效，重连或重投都会变）；绝不能在消费端重新 `UUID.randomUUID()`。

## 三种核心落地防线

### 方案一：业务唯一约束（最硬、最省心）

能落在业务表唯一索引里的，优先用唯一索引。例如一笔订单只能发一张同类型优惠券：

```sql
create table user_coupon (
  id bigint primary key auto_increment,
  user_id bigint not null,
  order_id bigint not null,
  coupon_type varchar(64) not null,
  created_at datetime not null,
  unique key uk_order_coupon (order_id, coupon_type)
);
```

关键思想是**把并发重复写入直接交给数据库的唯一索引冲突来拦截**，而不是在 Java 代码里“先 `SELECT` 查一下没有，再 `INSERT`”——高并发下两个线程同时查到“没有”，接着双双插入成功，代码级判重形同虚设。适合发券、支付流水、库存冻结流水、积分变更流水、订单快照等天然具备唯一业务键的场景。

### 方案二：独立消费日志表（最通用）

如果业务表本身不方便加唯一约束（例如纯累加操作或跨多表写入），单独建一张消费日志表，并把**“插消费日志 + 执行业务 + 标记成功”放在同一个本地数据库事务里**：

```sql
create table mq_consume_log (
  id bigint primary key auto_increment,
  message_id varchar(64) not null,
  consumer_name varchar(128) not null,
  status varchar(16) not null,
  retry_count int not null default 0,
  first_consume_time datetime not null,
  last_consume_time datetime not null,
  unique key uk_message_consumer (message_id, consumer_name)
);
```

```java
@Service
@RequiredArgsConstructor
public class OrderCreatedConsumerService {

    private static final String CONSUMER_NAME = "orderCreatedCouponConsumer";

    private final MqConsumeLogMapper consumeLogMapper;
    private final CouponService couponService;

    @Transactional(rollbackFor = Exception.class)
    public ConsumeResult consume(OrderCreatedEvent event, String messageId) {
        try {
            consumeLogMapper.insertStart(MqConsumeLogDO.start(messageId, CONSUMER_NAME));
        } catch (DuplicateKeyException exception) {
            return ConsumeResult.DUPLICATE;
        }

        couponService.issueByOrder(event.userId(), event.orderId());
        consumeLogMapper.markSuccess(messageId, CONSUMER_NAME);
        return ConsumeResult.SUCCESS;
    }
}
```

外层 Listener 只负责拿到结果后决定 ACK 边界（业务成功和重复消息都直接 `basicAck`，切忌对重复消息调 `basicNack` 制造重试噪声）：

```java
@RabbitListener(queues = RabbitMqConfig.ORDER_CREATED_QUEUE, ackMode = "MANUAL")
public void onMessage(OrderCreatedEvent event, Message message, Channel channel) throws IOException {
    long deliveryTag = message.getMessageProperties().getDeliveryTag();
    String messageId = message.getMessageProperties().getMessageId();

    if (!StringUtils.hasText(messageId)) {
        messageId = event.eventId();
    }

    try {
        orderCreatedConsumerService.consume(event, messageId);
        channel.basicAck(deliveryTag, false);
    } catch (Exception exception) {
        channel.basicNack(deliveryTag, false, false);
    }
}
```

### 方案三：状态机条件更新（零额外表）

订单取消、支付、退款、发货这类具备清晰单向状态流转的业务，直接把前置状态写进 `UPDATE` 的 `WHERE` 条件即可：

```sql
-- 订单超时关闭
update orders
set status = 'CLOSED',
    close_reason = 'TIMEOUT',
    closed_at = now()
where id = #{orderId}
  and status = 'WAITING_PAY';

-- 支付成功
update orders
set status = 'PAID',
    paid_at = now()
where id = #{orderId}
  and status = 'UNPAID';
```

第一次消费时 `WAITING_PAY -> CLOSED` 受影响行数为 `1`；重复消费时状态已是 `CLOSED`，受影响行数为 `0`，直接安全跳过。但要注意：**状态机只保护当前表的状态流转**，如果状态改完后还要发券、发短信或调第三方接口，那些外部副作用仍需独立传递幂等号。

### 为什么 Redis `SETNX` 不能单独兜核心幂等？

很多人会顺手写 `SET mq:consume:{consumerName}:{messageId} 1 NX EX 604800`。它的致命漏洞在于 Redis 和 MySQL 不在同一个事务里：如果 Redis `SETNX` 刚写入成功，业务写库前应用崩溃，消息重投回来看到 Redis 里已经有 Key，就会**误判为“已处理过”而直接丢弃**。

因此 Redis 去重只适合非核心通知防抖、或作为前置挡板，核心交易链路必须落在数据库唯一约束、消费日志表或状态机条件更新上。

## 端到端链路中的职责切分

把生产端和消费端拼在一起，每一步解决的问题清清楚楚：

<NoteFlow :steps="[
  { title: '1. 生产端本地事务 + Outbox', desc: '同事务写业务数据与事件表，消除提交后发 MQ 前的断点。' },
  { title: '2. Publisher Confirm + Return', desc: '确保消息安全抵达 Broker 并路由进队列；超时重试时复用同一个 eventId。' },
  { title: '3. 消费端本地事务 + 幂等防线', desc: '利用唯一约束 / 消费日志 / 状态机条件更新，保证重投不产生重复副作用；调用外部接口时同样透传业务幂等号。' },
  { title: '4. 事务提交后 basicAck', desc: '严禁先 ACK 后写库；即便在提交后、ACK 前极小窗口内宕机，重投回来也会被第 3 步稳稳接住。' }
]" />

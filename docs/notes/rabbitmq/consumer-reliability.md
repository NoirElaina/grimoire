---
title: RabbitMQ 消费者可靠性
sidebarTitle: 消费者可靠性
---

# RabbitMQ 消费者可靠性

生产端千辛万苦把消息安全送进了队列，消费端一旦写得草率，照样会丢消息、重复扣款、被毒丸消息打爆 CPU 或把数据库拖死。消费者可靠性必须同时守住五条防线：

| 消费端风险 | 对应防线与底层机制 |
| :--- | :--- |
| 收到消息还没写库就进程崩溃 | **Manual ACK**（数据库事务提交后再发 `basic.ack`） |
| 坏消息（毒丸）反复报错打爆集群 | `basicNack(..., false)` + `default-requeue-rejected: false` + 有限次延迟重试 + **DLQ** |
| ACK 前宕机或生产重发导致重复消费 | **数据库级幂等**（唯一约束 / 消费日志表 / 状态机条件更新） |
| 单节点囤积消息撑爆内存或压垮 DB | 合理控制 **`prefetch`**（AMQP `basic.qos`）与 **`concurrency`** |
| 外部接口（支付/短信/物流）重复执行 | 调用外部系统时透传 `requestId = messageId + consumerName` 或业务单号 |

## 底层机制：Spring 消费容器是怎么控速与确认的？

在 `application.yml` 中配置消费端基准参数时，每一项都直接作用于 `SimpleMessageListenerContainer` 与 AMQP 协议层：

```yaml
spring:
  rabbitmq:
    listener:
      simple:
        acknowledge-mode: manual
        prefetch: 10
        concurrency: 2
        max-concurrency: 8
        default-requeue-rejected: false
```

- **`acknowledge-mode: manual`**（对应枚举 `AcknowledgeMode.MANUAL`）：通知容器在订阅队列时发送 `basic.consume(noAck=false)`，且容器不替业务发 ACK，把确认权完全交给业务代码中的 `com.rabbitmq.client.Channel`。相比之下，原生自动 ACK（`NONE`）是 Broker 发出去就删（极易丢消息）；Spring `AUTO` 是容器根据方法是否抛异常代发 ACK/Reject（边界不如手动清晰）。
- **`prefetch: 10`**（底层 AMQP `basic.qos(10)`）：为每个消费者信道设置“未确认消息滑动窗口”。Broker 推满 10 条 `Unacked` 就停手，消费者每确认一条才补一条。它既保护消费者 JVM 堆内存不被积压消息撑爆，也避免慢消费者囤活导致其他空闲节点饥饿，同时把进程重启时的消息重投范围控制在 10 条以内。
- **`concurrency: 2` / `max-concurrency: 8`**：容器启动 2 个消费者线程（每个线程独占一条 AMQP `Channel` 和一个本地 `BlockingQueueConsumer`），高负载时动态扩到最多 8 个。并发绝不是越大越好——必须评估下游数据库连接池上限和行锁竞争。
- **`default-requeue-rejected: false`**：兜底安全阀。万一某处漏捕异常直接抛给容器，容器发 `basic.reject(requeue=false)` 而非 `true`，彻底封死毒丸无限循环的路。

## 分层设计：为什么 Listener 与 `@Transactional` Service 必须拆开？

把 `@Transactional` 直接贴在 `@RabbitListener` 方法上并在方法内调 `channel.basicAck(...)` 是典型隐患——因为 Spring AOP 代理真正执行数据库 `COMMIT` 是在方法返回之后，一旦提交阶段发生死锁或连接中断回滚，早一步发出的 `basicAck` 已经让 Broker 把消息删掉了。

把协议边界和事务边界拆成两层，每层类的职责非常干净：
- **`OrderCreatedConsumer`（Listener 层）**：无事务注解；负责从 `MessageProperties` 提取 `deliveryTag` 和 `messageId`（为空时兜底取 `event.eventId()`），根据 Service 的执行结果调用 `Channel#basicAck` 或 `Channel#basicNack`。
- **`OrderCreatedConsumerService`（Service 层）**：加 `@Transactional(rollbackFor = Exception.class)`；在同一本地事务内完成**消费日志表占位（`uk_message_consumer(message_id, consumer_name)`）+ 核心业务落库 + 标记成功**。Service 正常返回即意味着数据库 100% 提交，此时 Listener 再调 `basicAck` 绝无提前确认风险。

```java
@Component
@RequiredArgsConstructor
public class OrderCreatedConsumer {

    private final OrderCreatedConsumerService consumerService;

    @RabbitListener(queues = RabbitMqConfig.ORDER_CREATED_QUEUE, ackMode = "MANUAL")
    public void onMessage(OrderCreatedEvent event, Message message, Channel channel) throws IOException {
        long deliveryTag = message.getMessageProperties().getDeliveryTag();
        String messageId = message.getMessageProperties().getMessageId();
        if (!StringUtils.hasText(messageId)) {
            messageId = event.eventId();
        }

        try {
            consumerService.consume(event, messageId);
            channel.basicAck(deliveryTag, false);
        } catch (DuplicateMessageException exception) {
            // 重复消息说明之前已成功生效，直接 ACK 消掉，绝不 NACK
            channel.basicAck(deliveryTag, false);
        } catch (RetryableMessageException exception) {
            channel.basicNack(deliveryTag, false, false);
        } catch (Exception exception) {
            channel.basicNack(deliveryTag, false, false);
        }
    }
}
```

## 毒丸隔离、有限次退避重试与幂等底线

### 1. 绝不无限 `requeue=true`，改用阶梯延迟重试 + DLQ

一旦把 `basicNack(deliveryTag, false, true)` 写成 `requeue=true`，无法处理的毒丸消息会在毫秒内不断回队头、不断报错，瞬间把消费者打挂。正确流程是 `requeue=false` 配合有限次阶梯重试：

<NoteFlow :steps="[
  { title: '第 1 次失败 -> 延迟 10 秒重试', desc: '消息头附带 messageId、retryCount=1、firstFailureTime、lastFailureReason，避免只靠查零散日志。' },
  { title: '第 2 次失败 -> 延迟 30 秒重试', desc: '给下游瞬时抖动留出恢复喘息时间。' },
  { title: '第 3 次失败 -> 延迟 2 分钟重试', desc: '最后一次自动重试机会。' },
  { title: '超过 3 次 -> 进入终态死信队列（DLQ）', desc: '停止自动重试，触发告警，人工修复根因后安全重放（重放过程本身也受幂等保护）。' }
]" />

### 2. `redelivered` 只是提示，数据库防线才是真幂等

Broker 重新投递未 ACK 消息时，会在协议属性里把 `redelivered` 置为 `true`。**千万别拿 `redelivered` 当唯一幂等依据**——生产者因为 Confirm 丢包而重发的新消息，`redelivered` 依然是 `false`。

真正可靠的幂等永远落在存储层：
- **业务唯一约束**：`create unique index uk_order_coupon on user_coupon(order_id, coupon_type);`
- **消费日志表**：联合唯一键必须包含 `(message_id, consumer_name)`，支持同一条消息被多个不同业务消费者独立幂等处理：

```sql
create table mq_consume_log (
  id bigint primary key auto_increment,
  message_id varchar(64) not null,
  consumer_name varchar(128) not null,
  status varchar(16) not null,
  create_time datetime not null,
  update_time datetime not null,
  unique key uk_message_consumer (message_id, consumer_name)
);
```

- **状态机条件更新**：`update orders set status = 'CANCELED', cancel_time = now() where id = #{orderId} and status = 'PENDING_PAYMENT';`，只有影响行数为 `1` 才回补库存。
- **外部系统透传幂等号**：消费端调用支付、退款、物流、发券等三方接口时，必须传入 `requestId = messageId + consumerName` 或业务单号（`paymentNo` / `refundNo` / `couponIssueNo`）。

### 3. `prefetch` 与顺序消费的取舍

- 单条处理慢 / 含 DB 事务：`prefetch` 设小（`1`~`10`）；消息体很大时同样设小防 OOM；轻量快消费可适当调大。
- **严格顺序消费（如同一订单的创建 → 支付 → 发货事件）**：普通队列一旦多消费者并发（`concurrency > 1`），消息必然乱序。需要按业务 key（如 `orderId % N`）哈希路由到固定分片队列并保证**单队列单消费者 + `prefetch = 1`**，或者在业务层用状态机与版本号兜住乱序。

## 消费端监控面板：六个必盯指标

| 监控指标 | 含义 | 异常根因定位 |
| :--- | :--- | :--- |
| `ready` | 队列待投递消息数 | 持续攀升 → 消费速率低于生产速率、下游变慢或消费者全挂 |
| `unacked` | 已推给消费者未 ACK 数 | 居高不下 → 业务线程阻塞/死锁、漏写 `basicAck` 或 `prefetch` 太大 |
| `consumer count` | 在线消费者数量 | 跌为 `0` → 应用未起、监听容器异常停止或队列不存在 |
| `deliver / ack rate` | 投递与确认速率 | `deliver` 长期高于 `ack` → 消费端出现明显积压 |
| `redeliver rate` | 重投速率 | 骤增 → 业务持续报错、连接闪断或误用 `requeue=true` |
| `dead-letter count` | 死信队列消息数 | 任何新增都应告警 → 排查毒丸消息或下游硬故障 |

---
title: RabbitMQ 死信队列
sidebarTitle: 死信队列
---

# RabbitMQ 死信队列

在 RabbitMQ 里，“死信（Dead Letter）”不是一种特殊的协议消息类型，而是**在原队列中因为特定条件无法继续走正常消费流程、被 Broker 自动重新发布（republish）到死信交换机（DLX）的普通消息**。

Broker 内部在转发死信时，并不是直接把消息塞进死信队列，而是**以“内部发布者”的身份把消息重新发往原队列声明的 `x-dead-letter-exchange`**，同时在 Header 中追加 `x-death` 记录轨迹。触发这一机制只有三条路径：

| 触发条件 | `x-death` 的 `reason` | 典型业务场景 |
| :--- | :--- | :--- |
| 消费者调用 `basic.reject` / `basic.nack` 且 `requeue = false` | `rejected` | 发券异常、下游接口报错、JSON 反序列化失败 |
| 消息 TTL 过期（队列级或消息级） | `expired` | 订单 30 分钟超时延迟队列、多级退避重试队列 |
| 队列超过 `x-max-length` 容量上限，队头旧消息被挤出 | `maxlen` | 限制内存积压上限（如只保留最近 N 条通知） |

::: tip 区分边界：路由失败不进普通 DLQ
如果生产者发出的消息在 Exchange 阶段就没匹配到任何 Queue，消息压根没进过队列，不会触发队列的 DLX——那属于生产者路由失败，要靠 `mandatory + ReturnsCallback` 或 Alternate Exchange 兜底。
:::

## 两种业务语义与声明要点

不要一看到 DLX 就把它等同于“报错队列”。DLX 本质只是一个转发开关：
- **消费失败场景**：`business.exchange -> business.queue -> basicNack(requeue=false) -> business.dlx.exchange -> business.failed.dlq`，目的是把毒丸消息隔离出来保留现场。
- **延迟队列场景**：`order.exchange -> order.delay.queue（无消费者）-> TTL 过期 -> order.exchange -> order.timeout.queue`，目的是把过期消息精准送往业务队列。

用 Spring AMQP 声明时，核心用到 `ExchangeBuilder`、`QueueBuilder` 和 `BindingBuilder`。有两个初学者最常踩的拓扑误区：
1. **`x-dead-letter-exchange` 和 `x-dead-letter-routing-key` 必须配在“原业务队列”上，而不是配在 DLQ 上**。如果不设 `x-dead-letter-routing-key`，Broker 转发时会沿用消息最初的 Routing Key。
2. **DLX 本身只是个普通 Exchange**，必须显式声明一个 `Binding` 把 DLX 和 DLQ 连起来，否则死信转发出去后因为找不到队列依然会被静默丢弃。

```java
// 常量类 RabbitMqNames 收口所有名称，业务队列与死信队列均开启 durable(true)
@Bean
public DirectExchange orderEventExchange() {
    return ExchangeBuilder.directExchange(RabbitMqNames.ORDER_EVENT_EXCHANGE).durable(true).build();
}

@Bean
public DirectExchange orderDlxExchange() {
    return ExchangeBuilder.directExchange(RabbitMqNames.ORDER_DLX_EXCHANGE).durable(true).build();
}

@Bean
public Queue orderCreatedQueue() {
    return QueueBuilder.durable(RabbitMqNames.ORDER_CREATED_QUEUE)
        .deadLetterExchange(RabbitMqNames.ORDER_DLX_EXCHANGE)
        .deadLetterRoutingKey(RabbitMqNames.ORDER_CREATED_FAILED_ROUTING_KEY)
        .build();
}

@Bean
public Queue orderCreatedDlq() {
    return QueueBuilder.durable(RabbitMqNames.ORDER_CREATED_DLQ).build();
}

@Bean
public Binding orderCreatedBinding(Queue orderCreatedQueue, DirectExchange orderEventExchange) {
    return BindingBuilder.bind(orderCreatedQueue).to(orderEventExchange)
        .with(RabbitMqNames.ORDER_CREATED_ROUTING_KEY);
}

@Bean
public Binding orderCreatedDlqBinding(Queue orderCreatedDlq, DirectExchange orderDlxExchange) {
    return BindingBuilder.bind(orderCreatedDlq).to(orderDlxExchange)
        .with(RabbitMqNames.ORDER_CREATED_FAILED_ROUTING_KEY);
}
```

## 异常分流：什么时候重试，什么时候直接进 DLQ？

手动 ACK 模式下，消费者通过 `Channel#basicNack(deliveryTag, multiple, requeue)` 控制流向：
- `deliveryTag`：当前 `Channel` 内的消息投递序号（取自 `message.getMessageProperties().getDeliveryTag()`）。
- `multiple = false`：只拒绝当前这一条。
- `requeue = false`：不回原队列，直接触发原队列的 DLX 转发。千万别写成 `true`，否则必现异常的消息会无限重回队头打爆消费者。

在工程治理上，异常必须分类处理，不要一刀切：
- **可恢复的临时故障 → 延迟重试队列（有限次，超限再进最终 DLQ）**：下游接口 503、网络抖动、数据库连接池短暂不可用、Redis 临时超时。
- **不可恢复的硬错误 → 直接 `basicNack(false)` 进最终 DLQ + 告警**：JSON 格式非法、必填字段缺失、业务状态机不允许、代码必现 Bug、确认订单不存在。
- **重复消息（`DuplicateMessageException`）→ 直接 `basicAck`**：绝不重试，也不进 DLQ。

```java
@RabbitListener(queues = RabbitMqNames.ORDER_CREATED_QUEUE)
public void handle(OrderCreatedEvent event, Message message, Channel channel) throws IOException {
    long deliveryTag = message.getMessageProperties().getDeliveryTag();
    try {
        orderCreatedService.handle(event);
        channel.basicAck(deliveryTag, false);
    } catch (DuplicateMessageException exception) {
        channel.basicAck(deliveryTag, false);
    } catch (Exception exception) {
        log.error("consume order created failed, event={}", event, exception);
        channel.basicNack(deliveryTag, false, false);
    }
}
```

## 把 DLQ 做成可运维闭环：别变成垃圾桶

如果只建了 DLQ 却没人看、没告警、没重放入口，那只是把事故藏了起来。完整的死信治理需要三件套：

1. **解析 `x-death` 头定位根因**：Broker 每次转发死信都会在 Header 里写入 `x-death` 列表（每项包含 `queue`、`reason`、`count`、`time`、`exchange`、`routing-keys`）。通过 `message.getMessageProperties().getHeaders().get("x-death")` 就能一眼分辨是消费拒绝（`rejected`）、过期（`expired`）还是溢流（`maxlen`），以及已经死信过几次。
2. **审慎决定是否挂载 DLQ 消费者**：
   - 低频失败需要人工研判的，可以不挂消费者，直接配合管理台监控告警人工排查重放。
   - 需要自动落库告警的，可挂一个只做**记录 + 告警**的轻量 `@RabbitListener(queues = RabbitMqNames.ORDER_CREATED_DLQ)`，**绝不要在 DLQ 消费者里无脑把消息直接重发回原队列**（那等于变相制造死循环）。
3. **落库失败消息表支撑人工重放与忽略**：

```sql
create table mq_dead_message (
    id bigint primary key,
    message_id varchar(64) not null,
    exchange_name varchar(128) not null,
    routing_key varchar(128) not null,
    queue_name varchar(128) not null,
    payload text not null,
    headers text null,
    reason varchar(64) null,
    status tinyint not null, -- 0 未处理 / 1 已重放 / 2 已忽略 / 3 处理失败
    retry_count int not null default 0,
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_message_id(message_id)
);
```

## 高频踩坑与排查清单

- **配了 DLQ 但失败消息没进去**：依次核对原队列有没有 `x-dead-letter-exchange`、DLX 是否存在、DLX 与 DLQ 的 Binding Key 是否和 `x-dead-letter-routing-key` 匹配、消费失败是否传了 `requeue=false`。
- **所有业务共用一个 DLQ**：不要这么干！不同业务的失败原因、告警责任人和重放条件截然不同，应按业务队列一对一配对（`order.created.queue -> order.created.dlq`、`coupon.issue.queue -> coupon.issue.dlq`）。
- **死信环路死循环**：如果最终 DLQ 又配了 DLX 指回原队列，就会形成永久环路。必须把“有限次延迟重试队列”和“终态人工 DLQ”彻底隔离。

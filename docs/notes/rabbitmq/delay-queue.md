---
title: RabbitMQ 延迟队列
sidebarTitle: 延迟队列
---

# RabbitMQ 延迟队列

RabbitMQ 原生并没有内置一种名为 `DelayQueue` 的队列类型。工程里最通用、零插件依赖的实现方式，是巧妙组合 AMQP 的两个原生能力——**消息过期时间（TTL）+ 死信交换机（DLX）**：让消息先进入一个**不挂任何消费者**的缓冲队列静静等待，等 TTL 倒计时归零自然过期变成死信，再由 Broker 自动路由到真正挂着消费者的业务队列。

## 订单 30 分钟超时关单的底层流转

<NoteFlow :steps="[
  { title: '1. 创建订单并投递延迟消息', desc: '订单落库提交后，向 flashmart.order.exchange 发送 routingKey = order.delay 的超时检查消息。' },
  { title: '2. 暂存缓冲延迟队列（严禁挂消费者）', tag: 'x-message-ttl', desc: '消息进入 flashmart.order.delay.queue 等待 TTL 到期。因为没有消费者来取，它会一直留在队列里直到过期。' },
  { title: '3. Broker 判定过期并触发死信转发', tag: 'x-dead-letter-exchange', desc: '队列进程发现队头消息已超时，将其标记为死信（x-death 的 reason=expired），重写路由键为 order.timeout 后重新发回 flashmart.order.exchange。' },
  { title: '4. 业务队列消费并二次核验数据库', desc: '消费者监听 flashmart.order.timeout.queue，拿到消息后查库确认订单仍是待支付，再执行状态条件更新关单并回补库存。' }
]" />

### 队列声明时的三个核心参数（以及容易混淆的 `x-expires`）

在底层 `queue.declare` 帧的 `arguments` 字典里，真正起作用的是这三个参数：

| 队列参数 | 作用对象 | 单位 / 取值 | 底层行为 |
| :--- | :--- | :--- | :--- |
| `x-message-ttl` | **队列里的消息** | 毫秒整数（如 `30 * 1000`） | 消息在队列里停留超过该时长即过期；这是延迟队列的核心计时器 |
| `x-dead-letter-exchange` | **原队列的死信** | Exchange 名称 | 消息过期、被拒（`requeue=false`）或超长被挤出后，由 Broker 重新投递的目标交换机 |
| `x-dead-letter-routing-key` | **原队列的死信** | Routing Key | 死信重新投递时覆盖的新路由键，必须和下游业务超时队列的 Binding Key 精确匹配 |
| `x-expires`（易混！） | **队列本身** | 毫秒整数 | 队列若连续这么久没有任何消费者/声明/读取操作，**整个队列会被直接删除**（用于临时队列清理，千万别配到延迟队列上） |

## Spring Boot 拓扑声明与核心类解析

声明延迟拓扑时用到的核心类职责非常明确：
- **`ExchangeBuilder` / `DirectExchange`**：构建持久化直连交换机，负责把 `order.delay` 导向缓冲队列、把过期回流后的 `order.timeout` 导向超时处理队列。
- **`QueueBuilder.durable(...).withArguments(args)`**：把装有 `x-message-ttl`、`x-dead-letter-exchange`、`x-dead-letter-routing-key` 的参数 Map 随队列声明一起发给 Broker。
- **`BindingBuilder`**：建立两条绑定关系（`order.delay -> delayQueue` 和 `order.timeout -> timeoutQueue`）。

```java
// 常量收口：ORDER_EXCHANGE / ORDER_DELAY_QUEUE / ORDER_TIMEOUT_QUEUE / ORDER_DELAY_ROUTING_KEY / ORDER_TIMEOUT_ROUTING_KEY
@Bean
public DirectExchange orderExchange() {
    return ExchangeBuilder.directExchange(RabbitMqConfig.ORDER_EXCHANGE).durable(true).build();
}

@Bean
public Queue orderDelayQueue() {
    Map<String, Object> args = new HashMap<>();
    args.put("x-message-ttl", 30 * 1000);
    args.put("x-dead-letter-exchange", RabbitMqConfig.ORDER_EXCHANGE);
    args.put("x-dead-letter-routing-key", RabbitMqConfig.ORDER_TIMEOUT_ROUTING_KEY);

    return QueueBuilder.durable(RabbitMqConfig.ORDER_DELAY_QUEUE).withArguments(args).build();
}

@Bean
public Queue orderTimeoutQueue() {
    return QueueBuilder.durable(RabbitMqConfig.ORDER_TIMEOUT_QUEUE).build();
}

@Bean
public Binding orderDelayBinding(Queue orderDelayQueue, DirectExchange orderExchange) {
    return BindingBuilder.bind(orderDelayQueue).to(orderExchange).with(RabbitMqConfig.ORDER_DELAY_ROUTING_KEY);
}

@Bean
public Binding orderTimeoutBinding(Queue orderTimeoutQueue, DirectExchange orderExchange) {
    return BindingBuilder.bind(orderTimeoutQueue).to(orderExchange).with(RabbitMqConfig.ORDER_TIMEOUT_ROUTING_KEY);
}
```

### 收发关键点：绝不监听延迟队列、消费必查数据库状态

发送端把 `OrderTimeoutMessage` 发到 `ORDER_DELAY_ROUTING_KEY`；消费端**只监听 `ORDER_TIMEOUT_QUEUE`**（如果错监听了 `ORDER_DELAY_QUEUE`，消息刚入队就被秒消费，延迟完全失效）。

```java
@RabbitListener(queues = RabbitMqConfig.ORDER_TIMEOUT_QUEUE)
public void handleOrderTimeout(OrderTimeoutMessage message, Message rawMessage, Channel channel) throws IOException {
    long deliveryTag = rawMessage.getMessageProperties().getDeliveryTag();
    try {
        orderTimeoutService.handle(message.orderId());
        channel.basicAck(deliveryTag, false);
    } catch (Exception exception) {
        log.error("handle order timeout failed, orderId={}", message.orderId(), exception);
        channel.basicNack(deliveryTag, false, false);
    }
}
```

延迟消息本质上只是**“时间到了的提醒信号”**，绝不是最终业务事实——用户可能在第 29 分钟完成了支付，也可能早已手动取消，甚至消息可能被重复投递。因此在 `orderTimeoutService.handle(orderId)` 中必须二次查库，并用数据库状态机条件更新守住并发与幂等底线：

```sql
update orders
set status = 'CANCELED'
where id = ?
  and status = 'WAITING_PAYMENT';
```

只有受影响行数为 `1` 时，才代表本次确实由“待支付”流转为“已取消”，才允许去回补库存。

## 底层深挖：为什么消息级 TTL 会触发“队头阻塞”？

除了在队列上配统一的 `x-message-ttl`，RabbitMQ 还支持在单条消息的 `MessageProperties` 上通过 `setExpiration("30000")` 单独设置过期时间。但这两者在 Broker 内部的过期检查机制完全不同：

- **队列级 TTL（`x-message-ttl`）**：因为所有消息的存活时长完全相同，先入队的消息必然先过期。RabbitMQ 的队列进程只需要盯住**队头（Head）**，队头一到期立刻清理转发，时间复杂度 $O(1)$，没有任何阻塞问题。
- **消息级 TTL（`expiration`）**：RabbitMQ 为了避免遍历整个队列（动辄几万条消息）导致 CPU 飙升，**依然只检查队头消息是否过期**！这就引发了经典的**队头阻塞（Head-of-Line Blocking）**：如果先入队一条 30 分钟过期的消息 A，紧接着入队一条 10 秒过期的消息 B，就算 10 秒早就到了，只要 A 还没过期出队，B 就会被死死堵在后面，整整多等 29 分 50 秒才会被发现并转发。

因此工程上有条铁律：**用原生 TTL + DLX 时，绝不要往同一个延迟队列里混塞不同 `expiration` 的消息。** 固定延迟建单个队列；有几个固定档位（如 `5m`、`30m`、`2h`）就建几个对应队列；每条消息延迟完全动态时，再换延迟插件或数据库调度器。

### 利用 `x-death` 追踪死信来源

消息经由 DLX 转发后，Broker 会自动在 Header 里追加一个名为 `x-death` 的数组（记录原队列 `queue`、死信次数 `count`、时间 `time` 和原因 `reason`）。在消费者里通过 `message.getMessageProperties().getHeaders().get("x-death")` 可以读取：
- `expired`：正常 TTL 过期（延迟队列预期值）。
- `rejected`：消费者拒绝且不重入队。
- `maxlen`：队列超长被挤出。

## 进阶实战：用延迟队列搭多级退避重试

消费失败时如果直接 `requeue=true` 会瞬间打爆下游，利用多个固定 TTL 的重试队列就能做出优雅的指数退避：

<NoteFlow :steps="[
  { title: '主业务队列消费失败', desc: '捕获可恢复异常，结合 x-death 计数或重试表决定路由到哪一档重试队列。' },
  { title: '1 分钟重试队列（order.retry.1m.queue）', tag: 'TTL = 60000ms', desc: '到期后通过 DLX 重新路由回原业务队列。' },
  { title: '5 分钟重试队列（order.retry.5m.queue）', tag: 'TTL = 300000ms', desc: '再次失败拉长间隔，给下游数据库或三方接口留出恢复窗口。' },
  { title: '30 分钟重试队列 -> 最终 DLQ（order.failed.dlq）', tag: 'TTL = 1800000ms', desc: '超过最大重试次数后停止自动重试，转入人工死信队列并告警。' }
]" />

## 局限性与四种延迟方案选型

TTL + DLX 还有两个天然局限：一是 RabbitMQ 不是毫秒级精确定时器（转发受 Broker 负载与消费堆积影响）；二是已存在队列的 `x-message-ttl` 无法原地热修改。如果改用延迟插件，发送端通过 `msg.getMessageProperties().setHeader("x-delay", 30 * 1000)` 指定单条延迟（注意 `x-delay` 是插件 Header，与原生 `x-message-ttl` 不同）。

| 方案 | 适用场景 | 核心取舍 |
| :--- | :--- | :--- |
| **TTL + DLX** | 固定延迟档位（统一 30 分钟关单、多级重试） | 零插件、最通用稳定；多档位需建多队列 |
| **延迟消息插件** | 单条延迟完全动态且时长较短（分钟~小时级） | 拓扑极简；但官方插件已停止维护，云托管未必支持 |
| **数据库定时扫描** | 长期延迟（天/周级）或高可靠核心订单兜底巡检 | 强可控、可查询、可补偿，常与 MQ 搭配使用 |
| **专业调度系统** | 海量复杂定时任务、需要可视化运维 | 运维成本高，适合平台级需求 |

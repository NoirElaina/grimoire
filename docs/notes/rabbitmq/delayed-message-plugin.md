---
title: RabbitMQ 延迟消息插件
sidebarTitle: 延迟消息插件
---

# RabbitMQ 延迟消息插件

`rabbitmq_delayed_message_exchange` 插件改变了 RabbitMQ 延迟消息的底层发生位置：**原生的 `TTL + DLX` 是把消息丢进队列里等过期（Queue 层延迟），而延迟插件是直接把消息拦截并暂存在交换机内部（Exchange 层延迟）**，等到单条消息携带的 `x-delay` 倒计时归零，再按常规路由规则投递到目标队列。

## 底层原理：交换机本来不存消息，插件是怎么存住的？

标准 AMQP 协议里，Exchange 只是无状态的内存路由表，绝不持久化消息。安装 `rabbitmq_delayed_message_exchange` 插件后，它在 Broker 内部做了三件事：

1. **接管发布入口**：当消息发往类型为 `x-delayed-message` 的交换机时，插件检查 Header 里的 `x-delay`（毫秒整数）。如果没有该 Header 或值 `<= 0`，直接按底层真实路由类型（`x-delayed-type`）立刻转发；如果值 `> 0`，则拦截路由流程。
2. **写入节点本地 Erlang Mnesia 数据库**：被拦截的消息不会进任何 Queue，而是按 `(到期时间戳, 消息)` 为键写入当前 RabbitMQ 节点本地的 **Mnesia 表**（Erlang 内置分布式数据库，但该插件只存在当前节点本地盘/内存中）。
3. **Erlang 定时器扫描触发**：插件启动一个独立的 Erlang 进程维护定时调度，按到期时间不断触发，把到期消息从 Mnesia 表取出，交给 `x-delayed-type` 指定的原始交换机逻辑（如 `direct` 或 `topic`）完成真正的队列路由。

这也直接解释了为什么它没有 `TTL + DLX` 的**队头阻塞**问题（因为 Mnesia 按到期时间戳索引，短延迟不会排在长延迟后面），同时也埋下了后面会提到的**单点存储与海量堆积隐患**。

<NoteFlow :steps="[
  { title: '方案 A：原生 TTL + DLX（Queue 层延迟）', desc: 'Producer -> 普通 Exchange -> 延迟缓冲队列（等待 x-message-ttl）-> 过期转 DLX -> 业务队列 -> Consumer。零插件、集群高可用友好，但每档延迟需独立队列。' },
  { title: '方案 B：延迟消息插件（Exchange 层延迟）', desc: 'Producer -> x-delayed-message 交换机（暂存本地 Mnesia 等待单条 x-delay）-> 到期按 x-delayed-type 路由进业务队列 -> Consumer。拓扑极简，天然支持动态延迟。' }
]" />

## 插件安装与启用步骤

插件 `.ez` 包（Erlang 压缩模块归档）必须与 RabbitMQ 服务端版本严格对应，否则节点可能直接无法启动：

```bash
# 1. 查看 RabbitMQ 服务端版本与插件存放目录
docker exec rabbitmq rabbitmq-diagnostics server_version
docker exec rabbitmq rabbitmq-plugins directories -s

# 2. 将从官方 Release 下载的对应版本 .ez 文件拷入容器插件目录
docker cp rabbitmq_delayed_message_exchange-4.2.0.ez rabbitmq:/plugins/

# 3. 启用插件并重启节点生效
docker exec rabbitmq rabbitmq-plugins enable rabbitmq_delayed_message_exchange
docker restart rabbitmq

# 4. 验证插件处于已启用状态：[E*] rabbitmq_delayed_message_exchange
rabbitmq-plugins list | grep delayed
```

## Spring AMQP 集成：核心类与方法逐一拆解

在 Spring Boot 中接入延迟插件，一共涉及四个关键类/方法，不要盲目抄代码，搞清每个类的职责：

- **`CustomExchange`（继承 `AbstractExchange`）**：Spring AMQP 内置的 `DirectExchange`、`TopicExchange`、`FanoutExchange` 的类型名都是写死的，无法表示插件扩展出来的 `x-delayed-message`。因此必须用 `CustomExchange`，手动传入类型字符串 `"x-delayed-message"`，并在构造参数 `arguments` 里写入 `x-delayed-type: direct`（或 `topic`），告诉插件到期后按什么规则路由。如果误用 `new DirectExchange(...)`，`x-delay` 头会被完全无视。
- **`BindingBuilder.bind(...).to(CustomExchange).with(...).noargs()`**：与普通 `DirectExchange` 绑定不同，绑定到 `CustomExchange` 时最后必须调用 `.noargs()` 才会真正构建出 `Binding` 实例。
- **`MessageProperties#setDelayLong(Long)`**：底层就是往 AMQP 消息头的 `headers` Map 中写入键为 `"x-delay"` 的长整型毫秒值（旧版 Spring AMQP 为 `setDelay(Integer)`，受 `int` 上限约 24.8 天限制，超长延迟会溢出）。
- **`MessageProperties#getReceivedDelay()`**：消费端用于读取 Broker 投递过来时附带的延迟观测值。**注意**：如果消费者里还要继续发下一条消息，绝不要把收到的 `x-delay` 头原样拷贝过去，否则会触发意外的二次延迟。

```java
@Configuration
public class RabbitMqConfig {

    public static final String ORDER_DELAYED_EXCHANGE = "flashmart.order.delayed.exchange";
    public static final String ORDER_TIMEOUT_QUEUE = "flashmart.order.timeout.queue";
    public static final String ORDER_TIMEOUT_ROUTING_KEY = "order.timeout";

    @Bean
    public CustomExchange orderDelayedExchange() {
        Map<String, Object> args = new HashMap<>();
        args.put("x-delayed-type", "direct");
        return new CustomExchange(ORDER_DELAYED_EXCHANGE, "x-delayed-message", true, false, args);
    }

    @Bean
    public Queue orderTimeoutQueue() {
        return QueueBuilder.durable(ORDER_TIMEOUT_QUEUE).build();
    }

    @Bean
    public Binding orderTimeoutBinding() {
        return BindingBuilder.bind(orderTimeoutQueue())
                .to(orderDelayedExchange())
                .with(ORDER_TIMEOUT_ROUTING_KEY)
                .noargs();
    }
}
```

### 订单超时关闭与动态退避重试实战要点

在订单超时场景里，业务通常结合 **`TransactionSynchronizationManager.registerSynchronization(...)`** 在 `afterCommit()` 中计算 `Duration.between(LocalDateTime.now(), closeDeadlineTime)` 并调用 `setDelayLong(delay.toMillis())` 发往 `ORDER_DELAYED_EXCHANGE`。

而在消费端（只监听最终的 `ORDER_TIMEOUT_QUEUE`，绝不监听交换机），必须坚持一条底线：**延迟消息只是触发检查的闹钟，绝不等于“这个订单一定该取消”。** 在 `@Transactional` 业务方法里必须依次校验：
1. 订单是否存在、当前状态是否仍为 `PENDING_PAYMENT`（用户可能刚好支付或早已手动取消）。
2. 当前时间是否确实已超过 `closeDeadlineTime`（防止时钟偏移或人工误重放导致提前关单）。
3. 执行数据库状态条件更新 `cancelOrder(userId, orderId)`，**仅当受影响行数 `affected == 1` 时**，才去调用 `restoreStock(...)` 回补库存。

同样地，用它做**动态退避重试**时，只需在消息 Header 里维护一个 `retry-count` 计数器，每次失败按 `0 -> 10s`、`1 -> 30s`、`2 -> 120s` 动态设置 `setDelayLong(...)` 重发回延迟交换机；一旦超过最大次数，立刻改发往 `ORDER_DEAD_EXCHANGE` 终态死信队列，彻底省去建一堆 `retry.10s / retry.30s / retry.2m` 队列的麻烦。

## 上生产前必须正视的五个底层硬伤

正因为插件底层把未到期消息压在**单节点本地 Mnesia 表**里，且官方维护状态已变，上生产前必须把这五条风险掂量清楚：

::: danger 五大生产级限制
1. **官方仓库已停止维护**：`rabbitmq-delayed-message-exchange` 官方已标注不再维护，未来升级 RabbitMQ 主版本或迁移云托管实例时极可能遇到兼容与不支持问题。
2. **禁用插件直接丢数据**：官方明确提示，一旦禁用该插件，所有暂存在 Mnesia 中尚未到期投递的延迟消息会直接丢失。
3. **无副本高可用 + 不扛海量堆积**：消息停留在单个节点的 Mnesia 表里，不像 Quorum Queue 有 Raft 多数派副本；如果把 7 天自动确认收货、30 天会员到期提醒这类几十万条长期任务全塞进去，会拖垮节点内存、磁盘与重启恢复速度，节点物理损坏即丢数据。
4. **`mandatory` 路由保障失效**：普通消息发出去立刻路由，无队列匹配马上触发 `ReturnsCallback`；但延迟消息要在几十分钟后才路由，届时原始 TCP 连接可能早已断开、Binding 可能已变更，`mandatory` 无法按预期保护未来路由。
5. **非精确定时调度器**：实际消费时刻仍受 Broker 负载、队列积压和消费线程数影响。
:::

## 选型边界与常见报错

| 业务特征 | 推荐方案 |
| :--- | :--- |
| 固定延迟档位（如统一 30 分钟关单、多级重试） | **原生 TTL + DLX** + 数据库定时兜底扫描 |
| 短期（秒~小时级）、每条延迟动态变化、量级可控 | 可评估延迟插件（必须配套兜底扫描与消费幂等） |
| 长期预约任务（7 天收货、30 天提醒） | **数据库任务表 + 定时分片扫描** |
| 海量高并发动态延迟 | 专业调度平台或原生支持延迟队列的中间件 |

对于电商项目，最稳妥的演进顺序是：**第一版先用原生 `TTL + DLX` → 第二版补齐 Outbox 和数据库兜底扫描 → 只有真的出现高频动态短延迟需求时，再评估插件**。订单业务本身永远要配齐 `pay_expire_time`、`close_deadline_time`、状态条件更新、消费幂等与兜底扫描五道护栏。

**高频踩坑速查**：
- 启动报 `unknown exchange type 'x-delayed-message'`：未安装插件、版本不匹配，或忘了执行 `rabbitmq-plugins enable` 并重启节点。
- 启动报参数冲突：RabbitMQ 不允许把已存在的同名 `direct` 交换机原地改成 `x-delayed-message`，必须换新名称或确认无业务影响后删旧重建。

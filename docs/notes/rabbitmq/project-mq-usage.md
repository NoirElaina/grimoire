---
title: 项目里的 MQ 用法
sidebarTitle: 项目用法
---

# 项目里的 MQ 用法

把前面拆开讲的 AMQP 拓扑、事务同步、TTL + DLX、手动 ACK、幂等和 Outbox 全部放回一个真实的电商订单项目里，看整条链路怎么协同运转，以及每个环节为什么这么设计。

## 引入 MQ 的边界：什么该异步，什么必须同步

一条核心原则：**同步主链路只做必须立刻返回给用户看的核心状态变更（落订单、锁库存）；可以稍后做、允许短暂延迟、需要广播给多个下游的，交给 MQ。**

| 价值维度 | 订单域典型例子 | 不用 MQ 的直接后果 |
| :--- | :--- | :--- |
| **异步解耦** | 下单后发通知、加积分、写审计日志 | 任一非核心下游超时直接拖垮下单接口 |
| **削峰填谷** | 秒杀下单、库存异步同步、行为日志 | 瞬时洪峰流量直接把数据库打死 |
| **延迟触发** | 订单 30 分钟未支付自动关单 | 高频扫表拉爆 DB CPU，关单时机也不稳 |
| **失败重试** | 外部通知、物流推送临时失败 | 同步接口只能直接报错给用户 |
| **事件驱动** | `order.created` / `order.paid` 广播 | 订单服务被迫强耦合所有下游模块 |

## 订单域队列拓扑：按业务事件拆分，不共用大杂烩队列

不同下游的消费速度、重试策略和死信处理方式完全不同，必须按业务事件拆分独立队列，才能在积压时一眼看出是谁慢了：

<NoteTree :nodes="[
  {
    name: 'order.exchange',
    tag: '订单域主交换机',
    note: '统一承接 order.created、order.paid、order.timeout 等路由键',
    children: [
      { name: 'order.created.queue', tag: 'routingKey: order.created', note: '处理订单创建后的审计、通知、积分等异步下游' },
      { name: 'order.timeout.delay.queue', tag: 'TTL = 30min · 无消费者', note: '纯缓冲延迟队列，消息过期后经由 DLX 自动转入关闭队列' },
      { name: 'order.timeout.close.queue', tag: 'routingKey: order.timeout', note: '真正挂载消费者，二次查库并条件更新关闭超时订单、回补库存' },
      { name: 'order.dead.queue', tag: 'DLQ 终态死信队列', note: '隔离消费彻底失败的异常消息，告警并留待人工排查重放' }
    ]
  }
]" />

## 三条核心实战链路拆解

### 1. 下单发事件：事务边界 + Outbox 兜底

绝不能在 `@Transactional` 里写完订单就立刻 `rabbitTemplate.convertAndSend(...)`——只要后面的 `reserveStock(order)` 抛异常回滚，发出去的 MQ 根本撤不回来。
- **基础版**：通过 `TransactionSynchronizationManager.registerSynchronization(...)` 在 `afterCommit()` 中发送，确保数据库提交成功后再发。
- **生产强可靠版（Outbox 本地消息表）**：解决“数据库刚 `COMMIT`、准备发 MQ 时应用宕机”的断点。在同一个本地数据库事务里写订单表 + 写 `mq_outbox` 表，由后台定时任务按联合索引 `(send_status, next_retry_time)` 扫描投递，配合 `publisher confirm` 确认到达 Exchange、`mandatory return` 感知路由失败：

```sql
create table mq_outbox (
    id bigint primary key auto_increment,
    event_id varchar(64) not null,
    event_type varchar(64) not null,
    exchange_name varchar(128) not null,
    routing_key varchar(128) not null,
    payload json not null,
    send_status tinyint not null,
    retry_count int not null default 0,
    next_retry_time datetime not null,
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_mq_outbox_event (event_id),
    key idx_mq_outbox_retry (send_status, next_retry_time)
) engine = InnoDB default charset = utf8mb4 comment = 'MQ本地消息表';
```

### 2. 订单 30 分钟超时关单：TTL + DLX + 数据库状态机兜底

<NoteFlow :steps="[
  { title: '1. 下单提交后投递延迟消息', desc: '消息进入 order.timeout.delay.queue（不挂消费者），开始 30 分钟倒计时。' },
  { title: '2. TTL 到期自动转死信路由', desc: 'Broker 判定队头过期，经 DLX 重新路由进入 order.timeout.close.queue。' },
  { title: '3. 消费者二次查库 + 状态条件更新', desc: '支付回调与超时关单可能并发到达，消息也可能重投。消费者必须先查订单状态，再用数据库条件更新（WHERE id = ? AND status = WAIT_PAY）原子流转至 CLOSED。' },
  { title: '4. 仅影响行数为 1 时回补库存', desc: '受影响行数为 0 说明已被支付或已关闭，直接跳过，绝不重复释放预占库存。' }
]" />

### 3. 消费端分层：Listener 管 ACK，Service 管事务与幂等

把监听器和业务 Service 拆成两层：
- **Listener 层**（`@RabbitListener`）：不开事务，拿到 `Message` 里的 `deliveryTag` 和原生 `Channel`，调用 Service 成功后 `basicAck(deliveryTag, false)`，失败时 `basicNack(deliveryTag, false, false)` 送入重试或死信队列（绝不 `requeue=true`）。
- **Service 层**（`@Transactional`）：把消费幂等校验和业务写库放进同一个本地事务。常用四种幂等防线按场景搭配：

| 幂等方案 | 适用场景 | 底层防线 |
| :--- | :--- | :--- |
| **消费日志表（`mq_consume_log`）** | 通用事件消费，每条事件带唯一 `event_id` | 唯一索引 `uk_mq_consume_event(event_id)`（多消费者时用 `(event_id, consumer_name)`），冲突即判重复并直接 ACK |
| **业务唯一约束** | 创建类流水（如一笔订单只发一条积分/券） | 业务表联合唯一索引直接拦并发插入 |
| **状态机条件更新** | 订单关单、支付、退款等单向流转 | InnoDB 行锁保证只有第一次 `WHERE status = OLD` 返回 `1` |
| **Redis 幂等 Key** | 短期前置防抖 | 不能替代数据库最终兜底（防 Redis 成功但写库前宕机） |

```sql
create table mq_consume_log (
    id bigint primary key auto_increment,
    event_id varchar(64) not null,
    event_type varchar(64) not null,
    biz_id bigint not null,
    consume_status tinyint not null,
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_mq_consume_event (event_id)
) engine = InnoDB default charset = utf8mb4 comment = 'MQ消费日志';
```

## 面试与架构复盘串讲主线

被问到“项目里是怎么用 RabbitMQ 的，怎么保证消息不丢、不重复、不堆积？”时，顺着四段逻辑就能讲得非常扎实：

1. **业务定位**：用 RabbitMQ 做订单创建后的异步解耦（通知、审计、积分）以及订单 30 分钟超时自动关单，按业务事件拆独立队列避免互相拖累。
2. **生产端可靠**：绝不在数据库事务中间发消息；基础用 `afterCommit`，核心事件落 **Outbox 本地消息表** 同事务原子提交，后台定时扫描投递并开启 `publisher confirm`（确认到 Broker）与 `mandatory return`（捕获不可路由），重发时复用稳定 `event_id`。
3. **延迟关单闭环**：用 **TTL + DLX** 触发超时检查，消费者二次查库并用 `WHERE id = ? AND status = 'WAIT_PAY'` 状态机条件更新兜住支付并发，仅在影响行数为 `1` 时回补库存（辅以定时兜底扫表）。
4. **消费端可靠与幂等**：Listener 与 `@Transactional` Service 分层，事务提交后再 `manual ack`；失败 `nack(requeue=false)` 进有限次退避重试和 DLQ；重复消息通过 `event_id` 消费日志唯一键、业务唯一约束和状态机彻底兜住，线上盯紧 `ready`、`unacked` 和 `DLQ` 监控。各个环节的源码与配置细节可分别展开看 [Spring 事务同步与 MQ](/notes/rabbitmq/transaction-after-commit)、[延迟队列](/notes/rabbitmq/delay-queue)、[死信队列](/notes/rabbitmq/dead-letter-queue)、[MQ 消费幂等](/notes/rabbitmq/message-idempotency)、[生产者可靠性](/notes/rabbitmq/producer-reliability) 与 [消费者可靠性](/notes/rabbitmq/consumer-reliability)。

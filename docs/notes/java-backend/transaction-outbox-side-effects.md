---
title: 本地事务与外部副作用
sidebarTitle: 事务与外部副作用
---

# 本地事务与外部副作用

本地数据库事务（`@Transactional`）的能力边界非常明确：**它只能回滚参与同一个事务管理器的数据库连接操作**。凡是跳出当前 JDBC 连接的动作——发 RabbitMQ 消息、删 Redis 缓存、调第三方支付 HTTP 接口、发短信、写本地文件——全都是**外部副作用**。线上很多“幽灵消息”和“幽灵扣款”事故，根源都是把外部副作用直接写在了事务方法里，结果数据库事务回滚了，外部消息却已经发了出去。

## 轻量方案：`TransactionSynchronization.afterCommit`

对于允许极低概率丢失、风险可控的普通通知或缓存淘汰，可以通过 `TransactionSynchronizationManager` 注册一个事务同步回调，把外部动作推迟到**数据库真正提交成功之后**再执行：

```java
@Transactional(rollbackFor = Exception.class)
public Long createOrder(CreateOrderCommand command) {
    OrderDO order = orderFactory.create(command);
    orderMapper.insert(order);

    OrderCreatedEvent event = new OrderCreatedEvent(order.getId(), order.getOrderNo());
    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            rabbitTemplate.convertAndSend(
                RabbitMqConfig.ORDER_EXCHANGE,
                RabbitMqConfig.ORDER_CREATED_ROUTING_KEY,
                event
            );
        }
    });
    return order.getId();
}
```

这套写法的优点是简单直接：只要数据库事务回滚，`afterCommit()` 根本不会执行，彻底杜绝了“库回滚但消息发出”的倒挂现象。但它的弱点同样致命——**它解决不了提交之后的丢失问题**：一旦数据库已经 `COMMIT`，紧接着在执行 `afterCommit()` 时 MQ 网络闪断，或者应用进程刚好宕机重启，这条事件就永远丢了。因此，`afterCommit` 绝不是核心业务的最终可靠方案。

## 可靠事件投递：Transactional Outbox（本地消息表）模式

要保证“业务数据提交了，下游事件就一定能发出去；业务回滚了，事件也绝不存在”，工程界最成熟、落地成本最低的方案就是 **Transactional Outbox（本地消息表）模式**。它的核心思想非常朴素：**在本地事务里根本不碰 MQ，而是把待发送的事件作为一条普通记录，和业务表写进同一个数据库的同一事务里**，借助单库 ACID 事务捆绑两者的原子性，再由后台任务异步投递并持续重试。

<NoteFlow :steps="[
  {
    title: '1. 业务与事件同库同事务落盘',
    tag: '本地 ACID 保障',
    desc: '开启本地事务，先写订单表，再向同一数据库的 outbox_event 表插入一条 status=PENDING 的事件记录，随后直接提交事务。'
  },
  {
    title: '2. 后台任务定时扫描待发事件',
    tag: '异步 Relay',
    desc: '独立调度任务（或 CDC 监听 binlog）按 status=PENDING 且 next_retry_at <= now() 批量捞取待投递事件。'
  },
  {
    title: '3. 投递 MQ 并推进状态',
    tag: '退避重试',
    desc: '发送成功（配合 Broker 确认）则将记录更新为 SENT；发送失败则递增 retry_count 并按指数退避计算 next_retry_at 等待下次重试，超过上限转 FAILED 触发告警。'
  },
  {
    title: '4. 消费端基于 event_id 幂等处理',
    tag: '至少一次投递',
    desc: '由于网络超时或重试可能造成同一事件被重复投递，消费端必须依赖 event_id 唯一索引去重，最终达成端到端的精确一次效果。'
  }
]" />

### Outbox 表结构与索引设计

```sql
create table outbox_event (
    id bigint primary key auto_increment,
    event_id varchar(64) not null,          -- 全局唯一事件 ID，供消费端幂等去重
    aggregate_type varchar(64) not null,    -- 聚合类型，如 ORDER
    aggregate_id varchar(64) not null,      -- 业务主键，如订单 ID
    event_type varchar(64) not null,        -- 事件类型，如 ORDER_CREATED
    payload json not null,                  -- 序列化后的事件载荷
    status varchar(32) not null,            -- PENDING / SENT / FAILED
    retry_count int not null default 0,     -- 已重试次数
    next_retry_at datetime not null,        -- 下次允许重试的时间点
    created_at datetime not null,
    updated_at datetime not null,
    unique key uk_outbox_event_event_id (event_id),
    index idx_outbox_event_status_retry (status, next_retry_at)
);
```

联合索引 `idx_outbox_event_status_retry(status, next_retry_at)` 能让后台扫描任务高效命中待发送队列，避免全表扫描。

### 后台投递与消费端幂等闭环

在多实例部署环境下，定时任务（如 `@Scheduled(fixedDelay = 3000)`）可能同时在多台机器上跑。为了避免多个实例同时捞到同一条 `PENDING` 记录重复发消息，可以采用乐观锁抢占（`UPDATE outbox_event SET status = 'PROCESSING' WHERE id = ? AND status = 'PENDING'`）、MySQL 8 的 `SELECT ... FOR UPDATE SKIP LOCKED`，或者分布式任务调度框架分片执行。结合 [RabbitMQ 生产者可靠性](/notes/rabbitmq/producer-reliability) 开启 Confirm 确认后，即可把状态安全推进为 `SENT`。

即便发送端做了防重，分布式网络里“MQ 收到消息但更新 `SENT` 前进程崩溃”依然可能触发重复发送，因此**消费端幂等是不可妥协的最后一道防线**（详见 [MQ 幂等](/notes/rabbitmq/message-idempotency)）。消费端建一张去重表 `mq_consume_record`，对 `(event_id, consumer_name)` 建立唯一索引，在消费本地事务里先执行 `INSERT IGNORE`：

```java
@Transactional(rollbackFor = Exception.class)
public void handle(OrderCreatedEvent event) {
    boolean inserted = consumeRecordMapper.insertIgnore(event.eventId(), "stock-service") == 1;
    if (!inserted) {
        return; // 已消费过，直接幂等返回
    }
    stockService.freezeStock(event.orderId());
}
```

如果业务执行失败抛出异常，去重记录会和业务修改一起回滚，保证消息下次重新投递时依然能被正常消费。

## Redis 缓存淘汰与第三方支付调用的隔离策略

### 删除 Redis 缓存

更新商品数据库后删除 Redis 缓存同样属于外部副作用。千万不要在事务刚执行完 `update` 就立刻删缓存——如果后续逻辑抛异常导致事务回滚，缓存已经被误删；更糟糕的是如果删完缓存后事务还没提交，并发读请求瞬间把旧数据又回填进了缓存。常规做法是把 `stringRedisTemplate.delete(...)` 放进 `afterCommit()` 回调并配合合理的缓存 TTL 兜底；对一致性要求极高的核心数据，甚至可以通过 Outbox 记录 `CACHE_INVALIDATE` 事件或监听 MySQL binlog（Canal）异步重试删除。

### 第三方支付等慢 HTTP 调用

**绝对不要把调用支付宝、微信支付这类第三方 HTTP 接口包在数据库长事务里**。原因有三点：外部网络耗时动辄几百毫秒甚至数秒，会死死霸占数据库连接池和 InnoDB 行锁；支付请求一旦发出去就无法随数据库回滚；且网络超时后根本无法单靠返回值确定对方是否扣款成功。

标准的工程拆法是**状态机 + 短事务 + 回调对账**：

1. 短事务一：本地创建支付单，状态置为 `INIT`，立即提交事务释放数据库连接。
2. 事务外：发起第三方支付下单 HTTP 调用。
3. 短事务二：根据明确响应将支付单条件更新为 `WAIT_PAY` 或 `FAIL`；若遇到超时未知状态，保持 `INIT` 交由异步查单任务或第三方异步回调幂等推进最终状态，夜间再跑对账单兜底。

## 不同业务场景的方案选型

结合 [Spring 事务回滚规则](/notes/java-backend/transactional-rollback) 与 [Spring 事务传播行为](/notes/java-backend/transaction-propagation)，日常开发可以按业务容忍度直接对号入座：

| 业务场景 | 推荐落地方案 |
| --- | --- |
| 普通商品缓存淘汰 | `afterCommit` 删除缓存 + 合理 TTL 兜底 |
| 允许极小概率丢失的非核心通知 | `afterCommit` 异步发 MQ / 短信 |
| 订单创建、积分发放等核心异步事件 | 本地事务 + Outbox 消息表 + 消费端唯一键幂等 |
| 第三方支付、退款等资金交互 | 短事务落 `INIT` 流水 + 事务外调用 + 回调幂等 + 定时对账 |
| 高并发核心库存扣减 | 数据库条件更新 + 异步事件 + 定时核对 |

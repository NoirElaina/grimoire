---
title: RabbitMQ 生产者可靠性
sidebarTitle: 生产者可靠性
---

# RabbitMQ 生产者可靠性

很多人以为调用完 `rabbitTemplate.convertAndSend(exchange, routingKey, event)` 没抛异常，消息就稳了。其实这行代码在底层只做了一件事：**把序列化后的 AMQP 帧写进操作系统的 TCP Socket 发送缓冲区**。至于本地数据库事务后面会不会回滚、数据包在网线上会不会断、Broker 有没有落盘、Exchange 找不找得到匹配的队列，这行代码一无所知。

生产者可靠性必须把整段前半程的三道生死关全部守住：

| 关卡 | 潜在丢消息场景 | 对应机制与核心类 |
| :--- | :--- | :--- |
| **第一关：DB 事务与发送一致** | 事务内先发 MQ 后回滚（幽灵消息）；或 `afterCommit` 瞬间应用宕机（丢消息） | `TransactionSynchronizationManager`（轻量） / **Outbox 本地消息表**（核心强可靠） |
| **第二关：Producer → Broker** | TCP 闪断、Broker 宕机或磁盘告警拒收 | **Publisher Confirm**（`ConfirmCallback` + `CorrelationData`） |
| **第三关：Exchange → Queue** | Routing Key 拼错、漏配 Binding 或队列被删，消息静默丢弃 | `mandatory = true` + **`ReturnsCallback`**（`ReturnedMessage`） |

## 底层原理：Publisher Confirm 与 Mandatory Return 是怎么工作的？

### 1. Confirm 模式底层（`confirm.select` + 序号追踪）

当你在 `application.yml` 配置 `spring.rabbitmq.publisher-confirm-type: correlated` 时，Spring AMQP 的 `CachingConnectionFactory` 会在底层新建 Channel 时向 Broker 发送一条 `confirm.select` 帧，把该信道切入发布确认模式：
- 客户端在每条 `Channel` 内部维护一个从 `1` 开始递增的 **`publishSeqNo`**，同时用一张内存表（`SortedMap<Long, PendingConfirm>`）记录“哪个序号对应业务传入的哪个 `CorrelationData`”。
- 生产者发消息后**不会同步阻塞等回执**，而是继续发下一条（异步流水线高吞吐）。
- 当 Broker 接收消息并完成持久化落盘（对于 Quorum Queue 则是 Raft 多数派节点落盘）后，异步回传一帧 `basic.ack(deliveryTag=publishSeqNo)`；Spring 的 IO 线程收到后查表取出对应的 `CorrelationData`，回调你注册的 **`RabbitTemplate.ConfirmCallback`**，并唤醒 `CorrelationData#getFuture()`。

### 2. Return 机制底层（`mandatory` 标志位）

在 `application.yml` 开启 `publisher-returns: true` 和 `template.mandatory: true` 后，每帧 `basic.publish` 的 `mandatory` 标志位都会置为 `1`。如果 Exchange 存在但匹配不到任何 Queue，Broker 不会静默丢弃，而是立刻回发一帧 `basic.return`（包含 `replyCode=312`、`replyText=NO_ROUTE` 和原消息体），触发 **`RabbitTemplate.ReturnsCallback`**。

::: warning 必须记住的协议时序：先 Return，再 Confirm(ack=true)
当消息发到了存在的 Exchange、但找不到任何匹配队列时，Broker 会**先回传 `basic.return`（通知你 `NO_ROUTE`），紧接着再回传 `basic.ack(ack=true)`**（因为 Broker 确实收下并处理了这次发布）。所以千万别以为只看 Confirm 的 `ack=true` 就代表消息进了队列；同时收到 `NO_ROUTE` 时**绝不能盲目重试**——Routing Key 错配重试一万次也进不了队列，必须标记 `ROUTE_FAILED` 立即告警，修好拓扑后人工重发。
:::

## 核心类配置与使用要点

在 Spring Boot 中配置生产端可靠性，有四个关键类必须弄清边界：
- **`RabbitTemplate`**：全局单例发送门面。**注意：一个 `RabbitTemplate` 实例只能注册一个 `ConfirmCallback` 和一个 `ReturnsCallback`**，千万不要在多个业务 Service 里各自 `set` 互相覆盖，应该在统一配置类的 `@PostConstruct` 中集中注册，回调里再通过 `messageId` 路由更新 Outbox 表。
- **`CorrelationData`**：关联凭证对象，构造时必须传入稳定的业务 `eventId`（`new CorrelationData(event.eventId())`），用来把异步回来的 Confirm 回调和数据库里那条 Outbox 记录精确对上号。
- **`MessageProperties`**：AMQP 消息属性头容器。发送时通过 `MessagePostProcessor` 写入三个关键属性：`setMessageId(event.eventId())`（全链路追踪与消费端幂等）、`setType("order.created")`、`setDeliveryMode(MessageDeliveryMode.PERSISTENT)`（标记消息持久化，写入磁盘，配合 `durable` 交换机和 `durable` 队列组成**持久化三件套**）。
- **`ReturnedMessage`**：`ReturnsCallback` 的入参封装，提供 `getMessage()`、`getExchange()`、`getRoutingKey()`、`getReplyCode()`、`getReplyText()`，一次性把路由失败的完整现场打进告警日志。

```yaml
spring:
  rabbitmq:
    publisher-confirm-type: correlated
    publisher-returns: true
    template:
      mandatory: true
```

```java
@Configuration
@RequiredArgsConstructor
public class RabbitProducerConfig {

    private final RabbitTemplate rabbitTemplate;

    @PostConstruct
    public void init() {
        rabbitTemplate.setConfirmCallback((correlationData, ack, cause) -> {
            String messageId = correlationData == null ? null : correlationData.getId();
            if (ack) {
                log.info("MQ 发送到 Broker 成功，messageId={}", messageId);
                // 结合 Outbox：若未触发 Return，则将 message_outbox 更新为 SENT
                return;
            }
            log.warn("MQ 发送到 Broker 失败，messageId={}, cause={}", messageId, cause);
            // 核心消息绝不能只打日志：更新 Outbox 状态为 RETRY，等待退避重发
        });

        rabbitTemplate.setReturnsCallback(returned -> {
            String messageId = returned.getMessage().getMessageProperties().getMessageId();
            log.warn("MQ 消息无法路由，messageId={}, exchange={}, routingKey={}, replyCode={}, replyText={}",
                    messageId, returned.getExchange(), returned.getRoutingKey(),
                    returned.getReplyCode(), returned.getReplyText());
            // 标记 ROUTE_FAILED 并触发拓扑告警，切忌无限重试
        });
    }
}
```

## 核心交易的终极防线：Outbox 本地消息表

轻量场景用 `afterCommit` 能防止“事务回滚但 MQ 已发”，但挡不住“数据库刚 `COMMIT` 应用就宕机”。核心订单和资金链路必须落地 **Outbox 模式**：利用同一个关系型数据库的本地 ACID 事务，把“写业务表”和“写 `message_outbox` 表”原子捆绑。

<NoteFlow :steps="[
  { title: '1. 业务事务原子落库（NEW）', desc: '在 @Transactional 内完成创建订单、扣减库存，同时插入一条 status = NEW、携带全局唯一 event_id 的 message_outbox 记录。要么同成，要么同回滚。' },
  { title: '2. 后台调度器捞取发送（SENDING）', desc: '通过 @Scheduled（或 CDC 监听 Binlog）按联合索引 (status, next_retry_time) 批量扫描待发记录，标记 SENDING 后携带原 event_id 发送到 RabbitMQ。' },
  { title: '3. 异步回调驱动状态终结与退避重试', items: ['Confirm ack=true 且无 Return -> 标记 SENT', 'Confirm ack=false 或超时未回执 -> 退避重试（立即 -> 10s -> 1m -> 5m），超限标 FAILED 告警', 'ReturnsCallback (NO_ROUTE) -> 标 ROUTE_FAILED 立刻告警'] }
]" />

```sql
create table message_outbox (
  id bigint primary key auto_increment,
  event_id varchar(64) not null,
  event_type varchar(128) not null,
  aggregate_id varchar(64) not null,
  exchange_name varchar(128) not null,
  routing_key varchar(128) not null,
  payload json not null,
  status varchar(32) not null, -- NEW / SENDING / SENT / FAILED / ROUTE_FAILED
  retry_count int not null default 0,
  next_retry_time datetime not null,
  create_time datetime not null,
  update_time datetime not null,
  unique key uk_event_id (event_id),
  key idx_status_next_retry (status, next_retry_time)
);
```

### 退避重试与消费幂等的铁律

如果 Broker 其实已经收到了消息、只是回传的 Confirm ACK 在网络上丢包，生产者超时后会触发重发——**重复消息在强可靠链路里是必然产物，不是 Bug**。

为了不酿成重复消费，生产端必须守住一条铁律：**重试发送时，必须原封不动复用同一条业务事件的 `eventId` 和 `messageId`，绝不能在重试逻辑里重新 `UUID.randomUUID()`**。这样就算同一事件发了两次，消费端的 `(message_id, consumer_name)` 唯一约束也能瞬间识别并安全消化。

核心集群还应配合 **持久化三件套**（`durable` Exchange + `durable` Queue + `PERSISTENT` Message），对资金级业务进一步启用基于 Raft 共识的 **Quorum Queue**，消除单节点磁盘损坏丢消息风险。

---
title: RabbitMQ 总览
sidebarTitle: 专题首页
---

# RabbitMQ 学习笔记

RabbitMQ 远不只是“把消息丢进队列、另一头取出来”。一旦上了生产，真正决定系统稳不稳的是五个硬问题：消息怎么路由才不丢、消费确认和事务提交的边界在哪、超时延迟和失败重试怎么编排、重复投递怎么在业务层兜住，以及消息堆积时怎么一眼定位瓶颈。

这个专题按 **AMQP 模型 → Spring Boot 接入 → 事务同步 → 确认与延迟 → 死信与幂等 → 全链路可靠性 → 电商项目案例** 的主线展开。

## 知识版图

<NoteTree :nodes="[
  {
    name: 'RabbitMQ 核心专题',
    tag: '12 篇',
    note: '覆盖 AMQP 0-9-1 协议模型、Spring AMQP 3/4 实战与生产可靠性防线',
    children: [
      {
        name: '基础与接入',
        children: [
          { name: '消息模型与核心概念', note: 'Exchange / Queue / Binding / Routing Key、4 种交换机与队列指标' },
          { name: '安装配置与 Spring Boot 集成', note: 'Docker Compose、vhost 隔离、Spring AMQP 3/4 序列化器与拓扑声明' }
        ]
      },
      {
        name: '事务边界与确认机制',
        children: [
          { name: 'Spring 事务同步与 MQ', note: 'TransactionSynchronizationManager、afterCommit、@TransactionalEventListener 与 Outbox' },
          { name: 'ACK 确认机制', note: 'Publisher Confirm vs Consumer ACK、deliveryTag、multiple、requeue 与 prefetch' }
        ]
      },
      {
        name: '延迟、死信与幂等',
        children: [
          { name: '延迟队列（TTL + DLX）', note: '队列级/消息级 TTL、队头阻塞局限与订单超时关闭实战' },
          { name: '延迟消息插件（x-delayed-message）', note: 'CustomExchange、x-delay、官方停维风险与选型边界' },
          { name: '死信队列（DLX / DLQ）', note: '三种死信触发原因、x-death 追踪、重试队列分层与人工重放闭环' },
          { name: 'MQ 消费幂等', note: '业务唯一约束、消费日志表（message_id + consumer_name）与状态机条件更新' }
        ]
      },
      {
        name: '全链路可靠性与案例',
        children: [
          { name: 'MQ 可靠性总览', note: '最多一次 / 至少一次 / 业务恰好一次，五道防线与分级治理' },
          { name: '生产者可靠性', note: 'Outbox 本地消息表、correlated confirm、mandatory return 与持久化三件套' },
          { name: '消费者可靠性', note: 'manual ack、防毒丸无限 requeue、prefetch/concurrency 调优与监控指标' },
          { name: '项目里的 MQ 用法', note: 'FlashMart 订单事件、30 分钟超时关闭、幂等与 Outbox 完整落地' }
        ]
      }
    ]
  }
]" />

## 篇目导读与建议阅读顺序

| 分组 | 笔记 | 核心内容 |
| :--- | :--- | :--- |
| 基础 | [RabbitMQ 消息模型与核心概念](/notes/rabbitmq/message-model) | Exchange、Queue、Binding、Routing Key 与竞争/广播模型 |
| 接入 | [RabbitMQ 安装配置与 Spring Boot 集成](/notes/rabbitmq/install-spring) | Docker、vhost 权限、Spring AMQP 拓扑声明与 JSON 转换器 |
| 事务 | [Spring 事务同步与 MQ](/notes/rabbitmq/transaction-after-commit) | `afterCommit`、事务事件监听、线程/传播边界与外部副作用 |
| 确认 | [RabbitMQ ACK 确认机制](/notes/rabbitmq/ack-confirm-mechanism) | Consumer ACK、Publisher Confirm、`nack` 与 `prefetch` |
| 延迟 | [RabbitMQ 延迟队列](/notes/rabbitmq/delay-queue) | `TTL + DLX` 原理、多级重试与订单超时关闭 |
| 延迟 | [RabbitMQ 延迟消息插件](/notes/rabbitmq/delayed-message-plugin) | `x-delayed-message`、`x-delay` 安装配置与选型边界 |
| 兜底 | [RabbitMQ 死信队列](/notes/rabbitmq/dead-letter-queue) | 消费失败、消息过期、队列溢出与 `x-death` 排查 |
| 幂等 | [MQ 消费幂等](/notes/rabbitmq/message-idempotency) | `eventId`、唯一约束、消费日志表与状态机条件更新 |
| 可靠性 | [MQ 可靠性总览](/notes/rabbitmq/reliability-overview) | 生产者、Broker、消费者三段防线与可靠性分级 |
| 可靠性 | [RabbitMQ 生产者可靠性](/notes/rabbitmq/producer-reliability) | Outbox、Confirm、Return 与退避重试 |
| 可靠性 | [RabbitMQ 消费者可靠性](/notes/rabbitmq/consumer-reliability) | Manual ACK、毒丸隔离、死信补偿与队列监控 |
| 案例 | [项目里的 MQ 用法](/notes/rabbitmq/project-mq-usage) | 订单事件、超时关闭、消费幂等与 Outbox 串讲 |

如果从零开始系统梳理，建议按五步推进：
1. 先看 [消息模型与核心概念](/notes/rabbitmq/message-model) 和 [安装配置与 Spring Boot 集成](/notes/rabbitmq/install-spring)，把 AMQP 路由模型和 Spring AMQP 跑通。
2. 接着看 [ACK 确认机制](/notes/rabbitmq/ack-confirm-mechanism) 和 [Spring 事务同步与 MQ](/notes/rabbitmq/transaction-after-commit)，厘清“消息什么时候算发出去”以及“事务没提交为什么不能发”。
3. 再啃下延迟队列、死信队列和消费幂等，这三块是业务开发里出镜率最高的组合拳。
4. 用“可靠性”三篇把生产者、Broker、消费者的防线串成完整闭环。
5. 最后通读 [项目里的 MQ 用法](/notes/rabbitmq/project-mq-usage)，把零散机制放到真实电商订单链路里复盘一遍。

## 一条消息的完整生命周期

<NoteFlow :steps="[
  { title: 'Producer 发布消息', desc: '携带 exchange、routing key、稳定 messageId 与持久化标记，经由 Channel 发往 Broker。' },
  { title: 'Exchange 按 Binding 路由', desc: '根据 Direct / Topic / Fanout 规则匹配绑定队列；无匹配时由 mandatory return 退回。' },
  { title: 'Queue 持久化暂存', desc: '进入 Ready 状态等待投递；若配置了 TTL 或长度上限，超限时转为死信。' },
  { title: 'Consumer 拉取并执行业务', desc: '受 prefetch 限制进入 Unacked 状态，在本地事务内完成幂等校验与业务落库。' },
  { title: 'ACK / NACK 收尾', desc: '成功或重复消息 basicAck 删除；失败则 basicNack(requeue=false) 进入延迟重试或 DLQ。' }
]" />

## 线上排障速查入口

工程里最容易翻车的从来不是“不会调 `convertAndSend`”，而是路由丢失、无限重投、漏 ACK、重复消费和消息堆积。遇到异常按现象直奔检查点：

- **消息发了但消费者没收到**：优先查 Exchange 名称、Routing Key、Binding 绑定关系、队列是否存在，以及 `mandatory` + `ReturnsCallback` 日志。
- **业务出现重复执行**：优先查 Publisher Confirm 超时重试是否复用 `eventId`、Consumer ACK 是否在宕机前发出、以及消费端幂等表/唯一约束是否生效。
- **队列消息持续堆积**：优先看管理台的 `Ready`、`Unacked`、`Consumers` 数量、`prefetch` 配置，以及消费者下游 DB/HTTP 耗时。
- **消费持续报错**：优先看是否误用了 `requeue=true` 导致毒丸死循环，再查重试队列、DLQ 里的 `x-death` 头和异常堆栈。

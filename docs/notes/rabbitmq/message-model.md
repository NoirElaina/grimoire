---
title: RabbitMQ 消息模型与核心概念
sidebarTitle: 消息模型
---

# RabbitMQ 消息模型与核心概念

RabbitMQ 实现了 **AMQP 0-9-1** 协议。和很多人直觉里“生产者直接把消息塞进队列”不同，RabbitMQ 在生产者和队列之间刻意插入了一层 **Exchange（交换机）** 和 **Binding（绑定规则）**——正是这层解耦，让同一条业务事件可以同时路由给多个下游系统而互不干扰。

这一篇只聚焦消息在 Broker 内部怎么流转和建模，Spring Boot 落地代码放在下一篇 [安装配置与 Spring Boot 集成](/notes/rabbitmq/install-spring)。

## AMQP 核心拓扑与组件职责

在客户端与 Broker 之间，实际建立的是一条长 TCP 连接（`Connection`），上面复用多条轻量级的虚拟信道（`Channel`）来并发收发 AMQP 帧。进入 Broker 后，每个 `vhost` 内部维护着一套独立的交换机、队列与绑定拓扑：

<NoteTree :nodes="[
  {
    name: 'Virtual Host（vhost）',
    tag: '逻辑隔离空间',
    note: '类似 MySQL 的 database，不同环境或业务线用独立 vhost 隔离权限与拓扑',
    children: [
      {
        name: 'Exchange（交换机）',
        tag: '路由中枢',
        note: '不存储消息，只负责接收 Producer 发来的消息并按类型和 Binding 规则分发',
        children: [
          {
            name: 'Binding（绑定关系）',
            tag: '路由规则',
            note: '把 Exchange 和 Queue 关联起来，附带 Binding Key（如 order.created 或 order.#）',
            children: [
              { name: 'Queue（队列）', tag: '消息存储', note: '真正暂存消息的容器，等待 Consumer 消费并确认（ACK）后才删除' }
            ]
          }
        ]
      },
      {
        name: 'DLX / DLQ（死信交换机 / 死信队列）',
        tag: '异常与延迟兜底',
        note: '本质仍是普通的 Exchange 和 Queue，专门接收原队列拒绝、过期或溢出的消息'
      }
    ]
  }
]" />

| 组件 | 核心作用 |
| :--- | :--- |
| `Producer` | 发送消息的应用端 |
| `Exchange` | 接收消息并按路由规则转发，自身不持久化消息体 |
| `Binding` | 连接 Exchange 和 Queue 的静态规则（包含 Binding Key） |
| `Routing Key` | 生产者发送每条消息时携带的路由标签 |
| `Queue` | 存放消息的 FIFO 缓冲队列，直到消费者确认才移除 |
| `Consumer` | 订阅队列并处理消息的应用端 |
| `Ack` | 消费者告知 Broker“处理完成，可以删除” |
| `Nack / Reject` | 消费者拒绝消息，可选择是否重新入队（`requeue`） |
| `DLX / DLQ` | Dead Letter Exchange / Queue，死信交换机与死信队列 |

一个最小业务模型长这样：订单创建事件进入 `order.event.exchange`，携带路由键 `order.created`，经过 Binding 匹配进入 `coupon.issue.queue`（发券队列）。

## 消息到底怎么走：发给 Exchange，不是发给 Queue

生产者调用发送接口时，核心传三样东西：`exchange`、`routingKey` 和 `message body`（如 `{"orderId":10001,"userId":20001}`）。Broker 内部按固定四步流转：

<NoteFlow :steps="[
  { title: '1. 定位 Exchange', desc: '根据 exchange 名称找到对应交换机（如果不存在，Broker 会直接关闭当前 Channel 并返回 404 NOT_FOUND）。' },
  { title: '2. 匹配 Binding 规则', desc: '结合 Exchange 类型（Direct / Topic / Fanout）和消息携带的 routingKey，筛选所有匹配的 Queue。' },
  { title: '3. 路由入队或退回', desc: '匹配成功则投递到对应 Queue（多队列匹配时会各投一份引用）；若没有任何队列匹配，未开启 mandatory 时消息会静默丢弃，开启后通过 Return 退回生产者（或转入 Alternate Exchange）。' },
  { title: '4. 投递给 Consumer 等待确认', desc: 'Queue 按消费者预取窗口（prefetch）推送消息，等待 Ack 或 Nack。' }
]" />

::: tip 为什么有些教程看起来像“直接发给队列”？
RabbitMQ 内置了一个名字为空字符串 `""` 的**默认 Direct Exchange**。Broker 会自动把每个新创建的队列用“队列名作为 Binding Key”隐式绑定到这个默认交换机上。所以当你传 `exchange = ""`、`routingKey = "hello.queue"` 时，消息会直接落进 `hello.queue`。不过在真实工程里，建议始终显式声明业务 Exchange、Queue 和 Binding，方便治理、扩展多订阅和线上排障。
:::

## 四种 Exchange 路由类型

### Direct Exchange（精确匹配）

要求消息的 `routingKey` 与 `bindingKey` **完全相等**。
- 例如：`order.created -> coupon.issue.queue`、`order.paid -> delivery.create.queue`、`order.closed -> audit.log.queue`。
- 适合事件类型明确、路由关系清晰的常规业务。

### Topic Exchange（通配符分段匹配）

`routingKey` 用英文点号 `.` 分隔成多个单词，支持两种通配符：

| 通配符 | 含义 | 示例（Binding Key → 匹配结果） |
| :--- | :--- | :--- |
| `*` | 精确匹配**一个**单词 | `order.*` 匹配 `order.created`、`order.paid`（不匹配 `order.pay.timeout`） |
| `#` | 匹配**零个或多个**单词 | `order.#` 匹配 `order.created`、`order.pay.timeout`；`*.created` 匹配 `order.created`、`user.created` |

Topic 非常适合事件种类多、需要让审计/日志/通知模块宽泛订阅一类事件的场景。但灵活也意味着容易失控，团队必须提前约定好 `领域.实体.动作` 风格的路由键规范。

### Fanout Exchange（全量广播）

完全忽略 `routingKey`，直接把消息复制投递到**所有绑定在该 Exchange 上的队列**。适合配置刷新、全局广播通知或“多个下游系统都需要收到同一份事件”的场景。

::: warning 广播的常见误解
Fanout 是**“每个绑定队列一份”**，而不是“每个消费者实例一份”。如果一个队列下面挂了 3 个微服务实例，它们之间依然是**竞争消费**（一条消息只会被其中一个实例拿到）。想让多个业务都收到同一条消息，正确做法是**每个业务建自己的独立队列**，共同绑定到同一个 Exchange。
:::

### Headers Exchange（按消息头匹配）

忽略 `routingKey`，根据消息的 `headers` 属性键值（配合 `x-match: all / any`）做匹配。实际工程里极少使用——配置繁琐、排查不如 Direct/Topic 直观，绝大多数业务用 Topic 就足够了。

## Queue 核心参数与消息生命周期

队列负责暂存消息直到消费者确认。声明队列时有几个决定线上行为的关键参数：

| 参数 | 作用 | 业务队列推荐值 |
| :--- | :--- | :--- |
| `durable` | 队列元数据是否持久化到磁盘（重启不丢队列） | `true` |
| `exclusive` | 是否仅允许当前连接独占，连接断开即删 | `false` |
| `auto-delete` | 最后一个消费者断开后是否自动删除队列 | `false` |
| `x-message-ttl` | 队列级消息存活时间（毫秒），超时过期 | 按需（延迟/重试队列） |
| `x-dead-letter-exchange` | 消息变为死信后转发的目标 Exchange | 业务主队列强烈建议配置 |
| `x-dead-letter-routing-key` | 转发死信时重写的 Routing Key | 与 DLQ 绑定键对齐 |
| `x-max-length` | 队列最大消息条数，超限时按策略丢弃或转死信 | 按需防内存打爆 |

一条消息在队列里会依次流经：`published → routed → ready → delivered → unacked → acked / nacked / dead-lettered`。打开 RabbitMQ 管理台，最核心的四个监控数字直接对应这些状态：

| 管理台指标 | 含义 | 异常排查方向 |
| :--- | :--- | :--- |
| `Ready` | 队列里待投递的消息数 | 持续上涨说明消费速度跟不上生产速度，或消费者已宕机 |
| `Unacked` | 已推给消费者但尚未收到 ACK 的消息数 | 居高不下说明消费者卡死、下游超时、忘记 ACK 或 `prefetch` 过大 |
| `Total` | `Ready + Unacked` 总积压量 | 评估整体堆积水位 |
| `Consumers` | 当前在线监听的消费者数量 | 跌为 `0` 说明应用未启动、监听失败或连接断开 |

## 消费确认（ACK）与预取窗口（Prefetch）

### 手动确认的四种结果

消费者拿到消息后，Broker 不会立刻删掉它，而是移入 `Unacked` 集合等待回执：

| 动作 | Broker 行为 | 推荐场景 |
| :--- | :--- | :--- |
| `basicAck` | 确认成功，从队列彻底删除消息 | 业务处理成功、或判定为已处理过的重复消息 |
| `basicNack(requeue=true)` | 拒绝并重新放回原队列头部 | 极少使用；一旦代码有必现 Bug 会导致无限死循环打爆 CPU 和日志 |
| `basicNack(requeue=false)` | 拒绝且不回原队列，有 DLX 则转死信 | 不可恢复失败，或转入延迟重试/DLQ 流程 |
| `basicReject(requeue=false)` | 拒绝单条消息（不支持批量 `multiple`） | 同上，单条拒绝 |

### Prefetch（QoS 预取计数）

`prefetch` 限制了单个消费者最多同时持有多少条 `Unacked` 消息。比如 `prefetch = 10`，Broker 推满 10 条后就会暂停推送，等消费者每 ACK 一条再补发一条。

- **处理慢 / 涉及 DB 事务 / 内存敏感 / 需要公平分发**：`prefetch` 设小（如 `1`~`10`），避免某个慢消费者把消息囤在自己内存里，拖累其他空闲节点。
- **处理极快且轻量**：可以适当调大以减少网络往返等待。
- **强顺序要求**：不能随便调大并发和 `prefetch`。

## 实战建模：订单创建后的多下游解耦

假设订单创建后需要异步做三件事：**发优惠券、写审计日志、推消息通知**。千万不要把三段逻辑硬塞进一个队列、让一个消费者串行跑——那样推送超时会直接拖死发券，也没法分别设置重试和死信策略。

标准建模是**一交换机、多业务队列**：

<NoteTree :nodes="[
  {
    name: 'order.event.exchange',
    tag: 'Topic Exchange',
    note: '订单服务只管发一条 routingKey = order.created 的消息',
    children: [
      { name: 'coupon.issue.queue', tag: 'binding: order.created', note: '发券服务独立消费，可多实例横向扩容竞争消费' },
      { name: 'audit.log.queue', tag: 'binding: order.#', note: '审计服务订阅全部订单事件，慢也不影响发券' },
      { name: 'push.notify.queue', tag: 'binding: order.created', note: '通知服务独立配重试与 DLQ，失败互不牵连' }
    ]
  }
]" />

### 统一命名规范

清晰的命名能省掉一半排查时间，推荐按 `系统.模块.语义.角色` 命名，坚决杜绝 `test.queue`、`mq.queue1`：
- **Exchange**：`flashmart.order.event.exchange`、`flashmart.order.dlx.exchange`
- **Queue**：`flashmart.order.created.queue`、`flashmart.order.created.dlq`（死信统一 `.dlq` 后缀）
- **Routing Key**：`order.created`、`order.created.failed`

## 死信与全链路防丢全景

死信不是某种特殊格式的消息，而是原队列处理不了、被 Broker 自动转发到 `x-dead-letter-exchange` 的普通消息。触发条件只有三种：**消费者 `nack/reject` 且 `requeue=false`、消息 TTL 过期、队列超过 `x-max-length`**。死信队列（DLQ）不是垃圾桶，必须用来保留失败现场、告警排查与人工重放。

把整条消息链路拉平来看，每一段都有独立的丢失风险，RabbitMQ 只能保护中间几段，业务侧必须补齐首尾防线：

| 链路阶段 | 潜在风险 | 核心保护机制 |
| :--- | :--- | :--- |
| 业务写库后发消息 | 事务回滚却发了消息，或提交后应用宕机 | `afterCommit` / Outbox 本地消息表 + 补偿任务 |
| Producer → Exchange | 网络断连，Broker 未收到 | Publisher Confirm |
| Exchange → Queue | 路由键/绑定错误，消息无处可去 | `mandatory` + Return Callback / Alternate Exchange |
| Queue 存储 | Broker 崩溃重启丢内存数据 | `durable` 队列 + `PERSISTENT` 消息（核心用 Quorum Queue） |
| Consumer 处理 | 业务未完宕机，或异常无限重投 | Manual ACK + 延迟重试 + DLQ |
| 业务落地 | 网络重试导致重复投递 | 业务幂等（唯一约束 / 消费日志 / 状态机） |

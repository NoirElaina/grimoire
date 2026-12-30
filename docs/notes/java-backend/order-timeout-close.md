---
title: 订单支付超时关闭
sidebarTitle: 订单支付超时关闭
---

# 订单支付超时关闭

电商系统里“下单后 15 分钟未支付自动取消并回补库存”听起来是一道入门题，但真落地时几乎所有人都会踩进一个隐蔽的设计歧义里：前端倒计时显示 15 分钟，后端用 RabbitMQ 延迟队列 16 分钟后触发取消——那在第 15 分钟到第 16 分钟这 60 秒里，用户到底还能不能付款？

如果只拿“MQ 有没有把订单改写成 `CANCELED`”作为能否支付的依据，就会把业务规则和异步清理机制彻底搅混。这个案例最核心的工程思想只有一句话：**业务权限判断绝不依赖异步清理，而是把“用户支付硬截止时间”与“后台自动清理截止时间”彻底拆开。**

## 双时间字段与索引设计

在订单表 `orders` 里，不要指望每次查询都用 `create_time + 15 分钟` 动态推算——一旦后续业务要支持“普通订单 15 分钟、秒杀订单 5 分钟、预售订单 30 分钟”或者大促临时调整时长，硬编码规则就会把存量历史订单全部搞乱。正确做法是在建单瞬间把两个具体时间点直接固化落库：

| 字段 | 规则示例 | 面向角色与唯一职责 |
| --- | --- | --- |
| `pay_expire_time` | `create_time + 15m` | 前端倒计时与支付接口专用，决定**用户还能不能付款** |
| `close_deadline_time` | `pay_expire_time + 1m` | RabbitMQ 消费者与兜底扫描任务专用，决定**系统何时自动关闭订单** |

多出来的 1 分钟只是给网络抖动和临界点支付留出的系统缓冲，绝不是偷偷送给用户的隐藏支付时间。同时为了支撑后续的兜底扫描查询，在 `orders` 表上建立联合索引 `idx_orders_status_close_deadline (status, close_deadline_time)`——先按等值条件 `status = 'PENDING_PAYMENT'` 过滤待支付集合，再按 `close_deadline_time <= NOW()` 做范围扫描。

## 订单状态机与整体闭环流程

本案例的订单状态机只保留三条单向流转路径：`PENDING_PAYMENT -> PAID`（支付成功）、`PENDING_PAYMENT -> CANCELED`（超时关闭或用户主动取消），且 **`PAID` 绝不能再被超时关闭，`CANCELED` 绝不能再被支付**：

```mermaid
flowchart TD
    A["用户提交订单"] --> B["本地事务：写 orders / order_items / 扣库存 / 清购物车"]
    B --> C["固化 pay_expire_time 与 close_deadline_time"]
    C --> D["afterCommit 发送订单超时延迟消息"]
    D --> E["进入 RabbitMQ 延迟队列（TTL 16m）"]

    F["用户点击支付"] --> G{"状态=待支付 且 now <= pay_expire_time?"}
    G -- "否" --> H["拒绝支付（已过期则触发清理）"]
    G -- "是" --> I["SQL 条件更新为 PAID"]

    E --> J["TTL 到期转入死信队列 timeout.queue"]
    J --> K["消费者调用 cancelExpiredOrder"]
    K --> L{"待支付 且 now >= close_deadline_time?"}
    L -- "否" --> M["幂等忽略并正常结束"]
    L -- "是" --> N["SQL 条件更新为 CANCELED（affected=1 才恢复库存）"]
```

## 建单本地事务与 `afterCommit` 投递延迟消息

创建订单时，把写主表、写明细、条件扣减库存、清理购物车放进同一个 `@Transactional(rollbackFor = Exception.class)` 本地事务，并且 `createTime`、`payExpireTime`、`closeDeadlineTime` 和事件时间统一取自同一个 `LocalDateTime now`（避免 Java 时钟与 MySQL `NOW()` 混用产生细微漂移）：

```java
@Transactional(rollbackFor = Exception.class)
public Long createOrder(Long userId, CreateOrderRequest request) {
    LocalDateTime now = LocalDateTime.now();
    LocalDateTime payExpireTime = now.plus(PAYMENT_TIMEOUT);        // 15 分钟
    LocalDateTime closeDeadlineTime = payExpireTime.plus(AUTO_CANCEL_GRACE); // +1 分钟缓冲

    OrderDO order = new OrderDO();
    order.setUserId(userId);
    order.setStatus("PENDING_PAYMENT");
    order.setPayExpireTime(payExpireTime);
    order.setCloseDeadlineTime(closeDeadlineTime);
    order.setCreateTime(now);
    order.setUpdateTime(now);

    orderMapper.insert(order);
    orderItemMapper.batchInsert(order.getId(), request.getItems());
    productStockService.deductStock(request.getItems());
    cartService.removeCheckedItems(userId);

    OrderCreatedEvent event = OrderCreatedEvent.of(order, userId, now);
    registerAfterCommitSend(event);
    return order.getId();
}
```

发送 MQ 必须通过 `TransactionSynchronizationManager.registerSynchronization` 挂到 `afterCommit()` 回调里（底层机制见 [Spring 事务同步与 MQ](/notes/rabbitmq/transaction-after-commit.md) 与 [Spring 事务回滚规则](./transactional-rollback.md)）：如果在事务提交前发 MQ，一旦后面扣库存抛异常导致订单回滚，发出去的消息就会变成“幽灵事件”。

```java
private void registerAfterCommitSend(OrderCreatedEvent event) {
    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            rabbitTemplate.convertAndSend(
                RabbitMqConfig.ORDER_EXCHANGE,
                RabbitMqConfig.ORDER_CREATED_ROUTING_KEY,
                event
            );
            rabbitTemplate.convertAndSend(
                RabbitMqConfig.ORDER_EXCHANGE,
                RabbitMqConfig.ORDER_TIMEOUT_DELAY_ROUTING_KEY,
                event
            );
        }
    });
}
```

当然要清醒地认识到：`afterCommit()` 只能防“事务回滚却发了消息”，防不住“数据库刚提交，还没来得及发 MQ 应用就断电崩溃”。学习项目用 `afterCommit()` 起步很清晰；真正面向核心交易的生产系统，需要演进为**本地消息表（Outbox）**——在建单同一事务内写 `message_outbox`，由后台调度器扫描投递并等待 Broker Confirm 后标记 `SENT`。

### RabbitMQ 延迟取消拓扑（TTL + DLX）

延迟队列基于队列级 `x-message-ttl` 配合死信交换机实现（原理详解见 [RabbitMQ 延迟队列](/notes/rabbitmq/delay-queue.md) 与 [RabbitMQ 死信队列](/notes/rabbitmq/dead-letter-queue.md)）：

- 交换机 `flashmart.order.exchange`（DirectExchange）同时承接正常路由与死信回流；
- 延迟队列 `flashmart.order.timeout.delay.queue` **不挂载任何消费者**，仅配置三个参数：`x-message-ttl = 16 * 60 * 1000`、`x-dead-letter-exchange = flashmart.order.exchange`、`x-dead-letter-routing-key = order.timeout`；
- 真正消费队列 `flashmart.order.timeout.queue` 绑定 `order.timeout` 路由键，由消费者监听。

## 支付校验与超时取消的双重条件更新

### 支付接口：Java 语义拦截 + SQL 原子护栏

支付接口绝不能只看 `status == PENDING_PAYMENT` 就放行，因为 MQ 可能积压延迟，订单早已超过 `pay_expire_time` 但尚未被后台清理：

```java
@Override
@Transactional(rollbackFor = Exception.class)
public void payOrder(Long userId, Long orderId) {
    OrderDetailVO order = orderMapper.selectOrderDetail(userId, orderId);
    if (order == null) {
        throw new BusinessException(404, "订单不存在");
    }
    if (!ORDER_STATUS_PENDING_PAYMENT.equals(order.getStatus())) {
        throw new BusinessException("订单不存在或当前状态不可支付");
    }
    if (LocalDateTime.now().isAfter(order.getPayExpireTime())) {
        cancelExpiredOrder(userId, orderId);
        throw new BusinessException("订单已超时，请重新下单");
    }

    // 最终原子护栏：防止 Java 校验通过后几毫秒内刚好过期或被并发取消
    int affected = orderMapper.payOrder(userId, orderId);
    if (affected == 0) {
        cancelExpiredOrder(userId, orderId);
        throw new BusinessException("订单已超时或当前状态不可支付");
    }
}
```

对应的 SQL 更新语句把状态和截止时间全部写进 `WHERE` 条件：

```sql
UPDATE orders
SET status = 'PAID',
    pay_time = NOW(),
    update_time = NOW()
WHERE id = #{orderId}
  AND user_id = #{userId}
  AND status = 'PENDING_PAYMENT'
  AND pay_expire_time >= NOW();
```

### 超时取消：幂等关闭与精准回补库存

MQ 消费者本身保持极薄，只把消息转发给 `orderService.cancelExpiredOrder(userId, orderId)`。取消逻辑必须守住三条防线：

1. **非待支付状态直接静默返回**：订单可能已经支付、已被用户手动取消，或同一条 MQ 消息被重复投递，这些都不是异常，直接返回正常 ACK，避免无意义重试。
2. **未到 `close_deadline_time` 拒绝取消**：兜住配置误改、旧消息或人工补偿提前触发的场景。
3. **只有条件更新 `affected == 1` 才回补库存**：

```java
@Override
@Transactional(rollbackFor = Exception.class)
public void cancelExpiredOrder(Long userId, Long orderId) {
    OrderDetailVO order = orderMapper.selectOrderDetail(userId, orderId);
    if (order == null || !ORDER_STATUS_PENDING_PAYMENT.equals(order.getStatus())) {
        return;
    }
    if (LocalDateTime.now().isBefore(order.getCloseDeadlineTime())) {
        return;
    }

    List<OrderItemVO> items = orderMapper.selectOrderItems(orderId);
    if (items.isEmpty()) {
        throw new BusinessException("订单明细不存在");
    }

    // 依赖 InnoDB 行锁保证：同一订单即使并发消费两次，也只有一次 affected == 1
    int affected = orderMapper.cancelOrder(userId, orderId);
    if (affected == 0) {
        return;
    }
    restoreStock(items);
}
```

当“用户卡在最后 1 秒点击支付”与“MQ 超时取消”并发撞车时，无需引入分布式锁：MySQL 会对同一行 `orders` 记录加排他行锁，支付 SQL 与取消 SQL 必有先后——支付先胜则状态变 `PAID`，取消 SQL 返回 `affected = 0` 且不回补库存；取消先胜则状态变 `CANCELED`，支付 SQL 返回 `affected = 0` 拒绝支付。重复消费同样因为第二次 `affected = 0` 而天然幂等（详见 [MQ 消费幂等](/notes/rabbitmq/message-idempotency.md)）。

## 前端倒计时与分层防御全景

前端展示倒计时只使用后端返回的 `payExpireTime`（不展示 `closeDeadlineTime`），计算剩余秒数 `Math.max(0, Math.ceil((deadlineTimestamp - now) / 1000))`，倒计时归零后禁用或隐藏支付按钮。但前端只负责减少误操作的交互体验，真正的安全边界永远牢牢锁死在后端的 `payOrder()` 与 SQL 条件更新里：

| 防御层级 | 核心职责 | 拦截的风险 |
| --- | --- | --- |
| 前端倒计时 | 按 `payExpireTime` 禁用支付按钮 | 减少用户超时误点 |
| Java 支付校验 | 校验状态与 `pay_expire_time` | 明确表达业务规则与错误提示 |
| SQL 条件更新 | `WHERE status='PENDING_PAYMENT' AND pay_expire_time >= NOW()` | 拦截临界毫秒并发穿透与支付/取消竞态 |
| RabbitMQ 延迟消息 | TTL + DLX 异步触发 `cancelExpiredOrder` | 自动释放超时订单占用的库存 |
| 取消条件更新 | `affected == 1` 才执行 `restoreStock` | 防止 MQ 重复消费导致库存被多次回补 |
| 定时兜底扫描 | 走 `(status, close_deadline_time)` 索引分批捞取漏网订单 | 兜住 MQ 宕机、消息丢失或消费者长时间停机 |

## 迈向真实生产支付系统的演进方向

当前案例采用“模拟支付 + 超时关闭”，真正对接微信/支付宝等第三方渠道时，还需要补齐四块核心拼图：

1. **拆出独立支付单 `payment_order`**：记录 `payment_no`（唯一索引）、`order_id`、`channel`、`third_trade_no`（第三方流水号）、`amount` 和 `status`。用户点击支付只是创建支付单并跳第三方收银台，真正把订单推进到 `PAID` 要等第三方异步回调验签通过后，按 `third_trade_no` / `payment_no` 幂等更新支付单与订单主表（避免重复发积分或重复推发货单）。
2. **主动查单与日终对账**：如果第三方扣款成功但回调丢包，需要靠定时主动查单和每日对账文件把本地状态补齐（更多资金一致性模式见 [转账与订单一致性案例](./transfer-order-consistency-case.md)）。
3. **Outbox + 兜底扫描 + 监控指标**：监控面板上重点盯紧待支付订单量、已过 `pay_expire_time` 仍未关闭的滞留量、RabbitMQ Ready/Unacked/死信队列积压数以及取消/回补失败次数。
4. **完备的自动化回归测试**：覆盖正常按时支付后忽略迟到 MQ 消息、超时后拒绝支付、MQ 到点自动取消并回补库存、同一超时消息重复消费不重复加库存、并发支付与取消互斥，以及 MQ 堆积晚到后仍能准确清理这六类核心场景。

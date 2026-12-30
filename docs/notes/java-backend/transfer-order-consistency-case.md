---
title: 转账与订单一致性案例
sidebarTitle: 转账与订单一致性
---

# 转账与订单一致性案例

做金融转账或者电商下单，新人最容易把“一致性”简单理解成给 Service 方法贴一个 `@Transactional`。但真到了生产环境就会发现，核心问题从来不是“要不要加事务”，而是要划清边界：**钱、库存、订单、优惠券、MQ 消息和第三方支付渠道这些状态里，哪些能在同一个本地数据库事务里原子提交，哪些已经跨出数据库边界，只能靠状态机、幂等、补偿和对账去收口。**

## 同库本地转账：原子扣款与唯一约束兜底

如果转出账户、转入账户、转账单和资金流水都在同一个 MySQL 实例里，优先使用本地数据库事务（ACID），这是成本最低、一致性最强的方案。

写扣款逻辑时，**绝对不要写成“先 `SELECT balance` 到 Java 内存里判断 `balance >= amount`，再执行 `UPDATE`”**——在并发场景下，两条请求同时读到余额 100 元、同时通过 Java 校验、同时扣减 80 元，账户余额就会直接变成负数。正确的做法是把余额校验和扣减合并成一条带条件的行锁更新 SQL，依靠 InnoDB 的当前读与行锁保证原子性（隔离级别与锁机制详见 [MySQL 事务隔离与 MVCC](/notes/mysql/transaction-isolation-mvcc.md)）：

```sql
UPDATE account
SET balance = balance - #{amount}
WHERE id = #{fromAccountId}
  AND balance >= #{amount};
```

在 Java 里根据 `UPDATE` 返回的影响行数（`debitRows == 1`）判断扣款是否成功，而不是信任之前查出来的旧余额。把幂等号校验、转账单落库、条件扣款、入账和双边资金流水串进同一个事务：

```java
@Transactional(rollbackFor = Exception.class)
public void transfer(TransferCommand command) {
    String transferNo = command.transferNo();
    if (transferMapper.existsByTransferNo(transferNo)) {
        return; // 快速幂等返回
    }

    // 1. 先插待处理转账单，利用数据库唯一索引拦截并发重放
    transferMapper.insertPendingTransfer(command);

    // 2. 条件扣款：余额校验与扣减原子化
    int debitRows = accountMapper.debit(command.fromAccountId(), command.amount());
    if (debitRows != 1) {
        throw new BizException("BALANCE_NOT_ENOUGH");
    }

    // 3. 目标账户入账
    int creditRows = accountMapper.credit(command.toAccountId(), command.amount());
    if (creditRows != 1) {
        throw new BizException("TARGET_ACCOUNT_NOT_FOUND");
    }

    // 4. 记双边资金流水并推进转账单终态
    accountFlowMapper.insertDebitFlow(command);
    accountFlowMapper.insertCreditFlow(command);
    transferMapper.markSuccess(transferNo);
}
```

注意代码里 `existsByTransferNo` 只是第一道防线，高并发下两个相同请求可能同时通过 `exists` 检查；因此**必须在数据库层加上唯一索引兜底**：

```sql
ALTER TABLE transfer_order ADD UNIQUE KEY uk_transfer_no (transfer_no);
ALTER TABLE account_flow ADD UNIQUE KEY uk_flow_no (flow_no);
```

另外，如果系统同时存在“A 转给 B”和“B 转给 A”的并发转账，直接按请求顺序 `UPDATE` 账户行容易互相等待行锁形成死锁，实战里通常把涉及的账户 ID 按从小到大排序后再依次加锁或更新。

## 跨平台转账：为什么不能靠 `rollback`，必须上状态机 + Outbox + 补偿

一旦转账跨出本地数据库，涉及第三方支付平台、银行通道、清结算系统和 MQ，本地事务的 `rollback` 就彻底失效了——**你的数据库回滚不了第三方银行已经划出去的真金白银**。试想：本地扣款成功 -> 调第三方打款成功 -> 本地更新状态时网络超时抛异常，如果此时盲目回滚本地扣款，钱已经打给对方了，用户余额却原封不动退了回来，立刻酿成资损事故。

跨平台资金流转必须放弃简单的布尔状态（成功/失败），建立**严格单向流转的状态机**，保留明确的中间态：

<NoteFlow :steps="[
  { title: '本地事务冻结与落库', tag: 'INIT -> LOCAL_DEBIT_SUCCESS', desc: '在同一个本地事务内完成：建转账单、冻结/扣减本地余额、记资金流水、写 outbox_event 事件表。绝不在事务内发起任何远程 HTTP 或 MQ 调用。' },
  { title: '异步提交外部通道', tag: 'CHANNEL_SUBMITTED', desc: '独立调度器扫描 outbox_event，携带全局唯一 channel_request_no 幂等调用第三方支付渠道，推进为已提交中间态。' },
  { title: '双通道确认终态', tag: 'CHANNEL_SUCCESS -> SUCCESS', desc: '接收第三方异步回调 + 定时主动查询兜底（回调可能丢失）；确认成功后按条件状态更新落终态。' },
  { title: '明确失败走补偿冲正', tag: 'CHANNEL_FAILED -> COMPENSATED', desc: '只有在渠道明确返回失败（非超时未知）时，开启新事务写退款/冲正流水、退回余额并将单据置为 COMPENSATED / FAILED。' }
]" />

推进状态时，SQL 必须带上前置状态条件（乐观锁思想），绝不允许把已经 `SUCCESS` 的单据误改回 `FAILED`：

```sql
UPDATE transfer_order
SET status = 'CHANNEL_SUCCESS'
WHERE transfer_no = #{transferNo}
  AND status = 'CHANNEL_SUBMITTED';
```

这里有五条资金系统的保命准则：

1. **全链路幂等号贯通**：从入口的 `request_id`、本系统的 `transfer_no` 到发给渠道的 `channel_request_no` 一一绑定，既防用户连点重复扣款，也让第三方重复回调和次日对账有据可查。
2. **本地事务严禁夹杂外部调用**：把调用第三方接口、发 MQ、发短信全部移出 `@Transactional`，通过 Outbox 本地消息表解耦（落地模板见 [本地事务与外部副作用](./transaction-outbox-side-effects.md)）。
3. **超时不等于失败**：调第三方接口拿到 Read Timeout 时，钱可能已经扣了！此时单据必须留在 `CHANNEL_SUBMITTED` 中间态，靠主动查单接口或 T+1 对账文件确认真实结果，绝不能一超时就立刻给用户退款。
4. **补偿是新事务，不是回滚**：确认失败后的退款必须以新事务落一笔反向冲正流水、记清补偿原因并保证补偿本身幂等可重试。
5. **定时扫描与日终对账兜底**：线上必配定时巡检任务捞取滞留在中间态超时的单据，再配合每日与第三方通道的账单核对，把极小概率的漏单和长短款彻底兜住。

## 分布式订单创建：失败点拆解与三种一致性方案

电商下单往往串联着创建订单、扣库存、锁优惠券、发 MQ、创建支付单和超时关单。如果跨库、跨服务，同样不能幻想用一个 `rollback` 解决全部问题，而要逐个拆解失败点：

| 失败发生点 | 能否本地回滚 | 正确处置方式 |
| --- | --- | --- |
| 订单主表插入失败 | 可以 | 本地事务直接回滚，未产生外部副作用 |
| 库存扣减失败（同库） | 可以 | 同库同事务直接回滚订单记录 |
| 远程优惠券锁定失败 | 不能直接回滚上游 | 发起异步或同步补偿：取消订单 + 释放已预占的库存 |
| MQ 发送失败 | 本地事务已提交，不可回滚 | 依赖本地 `outbox_event` 表后台重试投递（见 [RabbitMQ 事务同步与 MQ](/notes/rabbitmq/transaction-after-commit.md)） |
| 支付单创建失败 | 不回滚已提交订单 | 订单留在待支付状态，允许用户重试拉起支付或等待超时关闭 |
| 下游扣减成功但本地更新失败 | 不能让下游自动回滚 | 靠全局单号幂等重试 + 定时对账与补偿修复 |

根据业务对实时一致性与开发成本的权衡，分布式订单通常在三种方案中择一落地：

<NoteTree :nodes="[
  {
    name: '分布式订单一致性方案选型',
    tag: '按边界权衡',
    note: '不要为用而用分布式事务，先看能否收敛到本地事务',
    children: [
      {
        name: '同库本地事务（首选）',
        tag: '强一致 / 成本最低',
        note: '订单、订单明细与库存同库时，begin -> insert order/item -> 条件扣减 stock -> commit，失败直接 rollback'
      },
      {
        name: 'TCC（Try / Confirm / Cancel）',
        tag: '资源预留型强一致',
        note: 'Try 冻结资金/库存/优惠券，Confirm 确认扣减，Cancel 释放冻结；适合账务与高价值稀缺资源，但每个参与方都要写三套接口并处理幂等、空回滚和防悬挂'
      },
      {
        name: 'Saga + 本地消息表（Outbox）',
        tag: '长流程最终一致',
        note: '把长链路拆成多个本地事务，正向顺序执行（建单 -> 扣库存 -> 锁券 -> 建支付单），任一步失败按逆序执行幂等补偿；适合跨多服务的电商主链路'
      }
    ]
  }
]" />

采用 **Outbox + 可靠消息** 驱动下游时，本地事务内同步写入 `order`、条件更新 `stock` 并插入 `outbox_event`（如 `OrderCreatedEvent`）；事务提交后由独立的 Outbox Sender 扫描投递到 MQ，发送成功标记 `SENT`，失败则按退避策略持续重试。下游消费者必须按 `message_id` 或业务单号做幂等去重（详见 [MQ 幂等](/notes/rabbitmq/message-idempotency.md)），处理成功再手动 ACK，多次失败转入死信队列并触发告警。

设计订单状态机时，同样要为 `CREATING`、`CREATED`、`PAYING`、`PAID`、`CANCELING`、`CANCELED`、`FAILED`、`COMPENSATING`、`COMPENSATED` 这些中间态留出位置。排查分布式失败时，别再问“怎么把整条链路一键回滚”，而是沿着四个问题逐一核对：**哪些资源已经成功占用？每个占用资源有没有对应的补偿动作？补偿动作是否幂等且失败可重试？中间态单据有没有定时扫描和对账兜底？** 把这四个问题答扎实，资金和订单的一致性就真正稳住了。

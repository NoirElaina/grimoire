---
title: Spring 事务同步与 MQ
sidebarTitle: 事务同步与 MQ
---

# Spring 事务同步与 MQ

在后端业务里，有一大类动作被称为**“事务后副作用”**：订单落库后发 MQ、商品更新后删 Redis 缓存、支付成功后通知第三方、注册后发短信/邮件、通过 WebSocket/SSE 推前端，或记录非核心审计日志。

它们的共同特点是：**结果强依赖数据库事务是否提交成功，但动作本身不在数据库 ACID 事务的管控范围内。** 数据库回滚时，绝不可能把已经飞出去的 MQ 消息或已经删掉的缓存撤回来。

## 为什么事务中间不能直接发 MQ？

如果在 `@Transactional` 方法体中间调用 `rabbitTemplate.convertAndSend(...)`，会同时埋下两颗雷：
1. **幽灵消息**：发完 MQ 后，后面某行代码（如扣库存、写明细）抛了异常导致整个数据库事务回滚，但 MQ 消息早已进入 Broker；消费者拿着 `orderId` 去查库，查不到记录直接报错。
2. **事务可见性竞态**：就算后面不抛异常，只要方法还没退出 AOP 代理，MySQL 还没执行真正的 `COMMIT`。在默认的 `READ COMMITTED` / `REPEATABLE READ` 隔离级别下，手快的消费者在几毫秒内就收到消息去查库，因为未提交数据对其他连接不可见，照样查不到订单。

## 底层原理：Spring 是怎么精准卡住“事务提交后”这个时间点的？

Spring 声明式事务的底层核心由三个类协同完成：

<NoteTree :nodes="[
  {
    name: 'TransactionInterceptor（AOP 拦截器）',
    tag: '代理入口',
    note: '拦截带 @Transactional 的方法，调用 PlatformTransactionManager 开启事务、执行目标方法，并在返回或抛异常后决定提交还是回滚'
  },
  {
    name: 'AbstractPlatformTransactionManager',
    tag: '事务模板骨架',
    note: '在 processCommit() 里严格按序执行：triggerBeforeCommit() -> triggerBeforeCompletion() -> 真正调用 JDBC Connection.commit() -> triggerAfterCommit() -> triggerAfterCompletion()'
  },
  {
    name: 'TransactionSynchronizationManager',
    tag: 'ThreadLocal 上下文容器',
    note: '内部维护 NamedThreadLocal<Set<TransactionSynchronization>>，把当前线程正在进行的事务和用户注册的所有回调对象绑定在一起；事务结束时自动清理防内存泄露'
  }
]" />

当你调用 `TransactionSynchronizationManager.registerSynchronization(...)` 传入一个 **`TransactionSynchronization`** 接口实现时，其实只是把你的回调对象塞进了当前线程的 `ThreadLocal` 集合里。真正的触发权在 `AbstractPlatformTransactionManager` 手里：

<NoteFlow :steps="[
  { title: '1. 开启事务并执行业务 SQL', desc: 'DataSourceTransactionManager 获取 JDBC Connection 并关闭 autoCommit，把连接和同步集合绑定到当前线程的 ThreadLocal。' },
  { title: '2. 正常提交分支（COMMIT）', tag: 'processCommit()', items: ['beforeCommit(readOnly)：数据库 COMMIT 前最后一道钩子；若此处抛异常会直接打断提交并触发回滚，绝不能在这里发 MQ 或删缓存', 'beforeCompletion()：无论提交还是回滚都会在动作前执行，用于清理临时资源', 'JDBC Connection.commit()：数据库事务真正落盘，数据对其他连接可见', 'afterCommit()：此时数据 100% 已提交，安全触发发 MQ、删缓存等外部副作用', 'afterCompletion(STATUS_COMMITTED)：事务收尾，清理 ThreadLocal'] },
  { title: '3. 异常回滚分支（ROLLBACK）', tag: 'processRollback()', items: ['业务抛异常或事务被标记为 rollback-only', '直接跳过 beforeCommit 与 afterCommit（MQ 根本不会发出）', 'beforeCompletion() -> JDBC Connection.rollback()', 'afterCompletion(STATUS_ROLLED_BACK)：可在此感知回滚状态做日志或非事务补偿'] }
]" />

### `TransactionSynchronization` 各回调方法职责速查

| 回调方法 | 触发时机 | 适合场景 | 禁忌 |
| :--- | :--- | :--- | :--- |
| `beforeCommit(boolean readOnly)` | DB `COMMIT` 前 | 轻量校验、JPA/Hibernate 手动 flush、预提交日志 | **禁发 MQ / 禁删缓存 / 禁调外部接口** |
| `beforeCompletion()` | 提交或回滚前 | 释放提交前的临时上下文资源 | 依赖提交结果的动作 |
| `afterCommit()` | DB `COMMIT` 成功后 | **发 MQ、删缓存、推 WebSocket/SSE、发领域事件** | 核心 DB 写入、长时间阻塞调用 |
| `afterCompletion(int status)` | 事务彻底完成后 | 根据 `STATUS_COMMITTED` / `STATUS_ROLLED_BACK` / `STATUS_UNKNOWN` 打日志、清理 ThreadLocal、回滚补偿 | 替代真正的事务边界 |
| `savepoint` / `savepointRollback` | 嵌套事务保存点 | `PROPAGATION_NESTED` 精细控制（常规业务极少用） | — |

## 两种工程写法与核心类解析

### 写法一：直接注册 `TransactionSynchronization`（附安全工具封装）

直接调 `TransactionSynchronizationManager.registerSynchronization(...)` 有个高频坑：如果当前线程**不在活跃事务里**（比如被人从非事务方法直接调用），会直接抛 `IllegalStateException: Transaction synchronization is not active`。

工程里通常会封装一个 `TransactionAfterCommit` 工具类，先用 `isSynchronizationActive()` 检查当前线程是否存在活跃的事务同步器：有事务就挂到 `afterCommit()`，没事务就直接同步执行：

```java
public final class TransactionAfterCommit {

    private TransactionAfterCommit() {}

    public static void run(Runnable action) {
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    action.run();
                }
            });
            return;
        }
        action.run();
    }
}
```

在 `OrderServiceImpl` 的 `@Transactional` 方法里使用就非常清爽：

```java
@Transactional(rollbackFor = Exception.class)
public Long createOrder(Long userId, CreateOrderCommand command) {
    Order order = orderRepository.create(userId, command);
    OrderCreatedEvent event = new OrderCreatedEvent(
        UUID.randomUUID().toString(), order.getId(), order.getOrderNo(), userId, LocalDateTime.now()
    );

    TransactionAfterCommit.run(() -> rabbitTemplate.convertAndSend(
        RabbitMqConfig.ORDER_EXCHANGE,
        RabbitMqConfig.ORDER_CREATED_ROUTING_KEY,
        event
    ));
    return order.getId();
}
```

如果需要同时感知回滚状态（比如释放外部预占资源或记录失败审计），则重写 `afterCompletion(int status)`，用常量 `STATUS_COMMITTED` / `STATUS_ROLLED_BACK` 分支判断。

### 写法二：解耦版 `@TransactionalEventListener`

如果不想让订单 Service 直接依赖 `RabbitTemplate` 和底层事务管理器，可以用 Spring 的事件机制把业务和 MQ 解耦。这里涉及三个核心类/注解：
- **`ApplicationEventPublisher`**：Spring 容器自带的事件发布器，业务方法在事务内调用 `publishEvent(event)` 把事件对象抛出去。
- **`@TransactionalEventListener`**：标注在监听器方法上。底层由 **`TransactionalApplicationListenerMethodAdapter`** 拦截——当它发现当前线程存在活跃事务时，**不会立刻执行监听方法**，而是自动把自己包装成一个 `TransactionSynchronization` 注册进 `TransactionSynchronizationManager`，等到指定的 `TransactionPhase` 再真正回调。
- **`TransactionPhase`（枚举）**：支持 `BEFORE_COMMIT`、`AFTER_COMMIT`（默认且最常用）、`AFTER_ROLLBACK`、`AFTER_COMPLETION` 四个阶段。

```java
// 1. 领域事件 Record
public record OrderCreatedApplicationEvent(
    String eventId, Long orderId, String orderNo, Long userId, LocalDateTime occurredAt
) {}

// 2. 业务 Service：只管发事件，完全不知道 MQ 的存在
@Transactional(rollbackFor = Exception.class)
public Long createOrder(Long userId, CreateOrderCommand command) {
    Order order = orderRepository.create(userId, command);
    applicationEventPublisher.publishEvent(new OrderCreatedApplicationEvent(
        UUID.randomUUID().toString(), order.getId(), order.getOrderNo(), userId, LocalDateTime.now()
    ));
    return order.getId();
}

// 3. 独立监听器：按阶段分别响应
@Component
public class OrderCreatedEventListener {
    private final RabbitTemplate rabbitTemplate;

    public OrderCreatedEventListener(RabbitTemplate rabbitTemplate) {
        this.rabbitTemplate = rabbitTemplate;
    }

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void afterCommit(OrderCreatedApplicationEvent event) {
        rabbitTemplate.convertAndSend(
            RabbitMqConfig.ORDER_EXCHANGE, RabbitMqConfig.ORDER_CREATED_ROUTING_KEY, event
        );
    }

    @TransactionalEventListener(phase = TransactionPhase.AFTER_ROLLBACK)
    public void afterRollback(OrderCreatedApplicationEvent event) {
        log.warn("order create rolled back, orderNo={}", event.orderNo());
    }
}
```

::: warning `fallbackExecution` 的坑
`@TransactionalEventListener` 默认 `fallbackExecution = false`——也就是说，如果发布事件的方法**没有开启事务**，监听器会**静默不执行**（连报错都没有，排障非常隐蔽）。虽然可以改成 `fallbackExecution = true` 让无事务时也执行，但业务里要慎用，避免弱化“必须事务提交后执行”的契约。
:::

## 三个必须吃透的边界陷阱

### 1. 异常边界：`afterCommit` 抛异常绝不会让数据库回滚

因为 `afterCommit()` 执行时 JDBC 的 `Connection.commit()` 已经结束了，数据库早就落盘。如果 `afterCommit()` 里发 MQ 抛了异常，订单不会回滚，只会向调用方抛错（如果前面还有其他 `afterCommit` 回调，也可能受影响）。因此必须做好 `try-catch` 告警，核心消息则必须换 Outbox。

### 2. 线程边界：异步子线程拿不到父线程的事务上下文

因为 `TransactionSynchronizationManager` 底层是 `ThreadLocal`，如果在 `@Transactional` 方法里开 `CompletableFuture.runAsync(...)`，在子线程里注册同步回调会直接失效或报错。正确姿势是：**在事务主线程注册 `afterCommit()`，在回调里面再把发 MQ 扔给 `taskExecutor` 线程池异步执行**。

### 3. 传播行为边界：`Propagation.REQUIRES_NEW` 会提前触发

如果内层方法标注了 `Propagation.REQUIRES_NEW`，Spring 会挂起外层事务、开启一条全新的独立数据库连接和同步器集合。内层方法一结束，内层事务就会立刻提交并触发它的 `afterCommit()` 发 MQ——此时就算外层事务随后抛异常回滚，内层数据和已经发出去的 MQ 也收不回来了。不清楚传播边界时不要随便套 `REQUIRES_NEW`。

## 为什么 `afterCommit` 只解决了一半问题？升级到 Outbox

`afterCommit` 保证了**“数据库回滚，MQ 绝不发”**，但它挡不住反向故障：**“数据库刚 `COMMIT` 成功，下一毫秒进程 OOM 崩溃、机器断电或 RabbitMQ 断网，`afterCommit` 里的消息彻底丢了”**。

对于不能丢的核心交易事件，生产标准解法是 **Outbox（本地消息表）模式**：利用关系型数据库自身的本地事务 ACID，把“写订单表”和“写 `outbox_event` 表”绑成同一个原子提交——要么一起成功，要么一起回滚；提交后由后台定时任务（或 Debezium CDC 监听 Binlog）异步扫描投递到 RabbitMQ，收到 Publisher Confirm 后再把状态更新为 `SENT`：

```sql
create table outbox_event (
    id bigint primary key,
    event_id varchar(64) not null,
    event_type varchar(64) not null,
    aggregate_id varchar(64) not null,
    payload text not null,
    status tinyint not null,
    retry_count int not null default 0,
    next_retry_time datetime not null,
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_event_id(event_id),
    key idx_status_retry(status, next_retry_time)
);
```

### 方案选型对比与上下游配合

| 方案 | 核心类 / 载体 | 适用场景 | 仍需配合的机制 |
| :--- | :--- | :--- | :--- |
| `TransactionSynchronizationManager` | `TransactionSynchronization` | 单方法轻量级副作用（删缓存、普通通知） | — |
| `@TransactionalEventListener` | `ApplicationEventPublisher` | 领域事件解耦、一对多监听器 | 确认发布方处于活跃事务 |
| **Outbox 本地消息表** | `outbox_event` 表 + 调度器/CDC | 核心订单、支付、资金事件（绝不能丢） | **Publisher Confirm + ReturnsCallback + 消费端幂等** |

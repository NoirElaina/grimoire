---
title: MySQL 事务与锁
sidebarTitle: 事务与锁
---

# MySQL 事务与锁

事务和锁不是背给面试官听的概念。写高并发后端代码时，你真正必须答得出来的问题只有五个：**事务边界划在哪、哪些 SQL 会加锁、锁的范围到底有多大、死锁发生时怎么拿现场并根治、以及 Spring `@Transactional` 什么时候会悄悄失效**。

## 事务边界：收口在 Service，严禁夹带慢操作

Java 后端统一把事务边界放在 Service 层，因为 Service 方法才表达一个完整的业务动作（Mapper 只是一条 SQL，Controller 不该关心数据库事务细节）。如果把事务散落到每个 Mapper 上，就会出现“订单插入提交了，下一行库存扣减失败”的数据撕裂：

```java
@Service
public class OrderServiceImpl implements OrderService {

    @Override
    @Transactional(rollbackFor = Exception.class)
    public Long createOrder(CreateOrderCommand command) {
        Long orderId = orderMapper.insertOrder(command);
        orderItemMapper.batchInsert(orderId, command.items());
        stockMapper.deductStock(command.items());
        cartMapper.deleteChecked(command.userId());
        return orderId;
    }
}
```

这里的 **`@Transactional(rollbackFor = Exception.class)`** 会在进入 `createOrder` 时借出一条 JDBC 连接、关闭自动提交并在当前线程的 `ThreadLocal` 里开启事务上下文，保证四个 Mapper 共享同一个事务连接。

**事务里绝对不能放的七类操作**：远程 HTTP/RPC 调用、同步等待 MQ 消费结果、发邮件/短信、大文件上传处理、大循环逐条查写数据库、用户交互等待、复杂慢报表查询。

看一个典型的反面案例：

```java
@Transactional(rollbackFor = Exception.class)
public void payOrder(Long orderId) {
    orderMapper.markPaid(orderId);
    paymentClient.confirmWithRemote(orderId);
    couponClient.issueCoupon(orderId);
}
```

一旦远程 `paymentClient` 或 `couponClient` 抖动 5 秒，当前事务对 `orders` 那一行持有的排他锁就会死死占住 5 秒，数据库连接也一直不还池；更糟糕的是，如果发券接口超时抛异常导致本地数据库回滚，但对方发券服务其实已经执行成功，就会出现“钱退了/状态回滚了，券却发出去了”的分布式不一致。

正确的拆分姿势是：**事务内只做本地状态更新 + 写本地消息表（Outbox）；等事务提交成功后，再异步发 MQ 或调用外部系统**。

## 快照读、当前读与条件更新兜住并发

InnoDB 默认隔离级别是 `REPEATABLE READ`（可重复读）：

| 隔离级别 | 工程直觉 |
| --- | --- |
| `READ UNCOMMITTED` | 可能读到未提交脏数据，业务基本不用 |
| `READ COMMITTED` | 每次读都看最新已提交版本，基本无间隙锁，锁冲突更小 |
| `REPEATABLE READ` | InnoDB 默认，同一事务内普通 `SELECT` 复用同一个 MVCC 快照 |
| `SERIALIZABLE` | 普通读也加共享锁，并发吞吐最低，仅特殊场景使用 |

线上不要随意改动全局隔离级别。真正决定并发稳不稳的，是分清**快照读**（普通 `SELECT`，走 MVCC 历史快照、不加锁）和**当前读**（`SELECT ... FOR UPDATE`、`SELECT ... FOR SHARE`、`UPDATE`、`DELETE`、`INSERT`，读最新已提交版本并加锁），并善用**条件更新**。

### 场景一：用户支付与 MQ 超时取消并发撞车

线程 A（用户支付）和线程 B（MQ 超时取消）几乎同时打到同一笔订单时，绝不要“先 `SELECT` 看状态是不是 `PENDING_PAYMENT`，再在 Java 里 `if` 后去 `UPDATE`”，而是把前置状态直接写进 `UPDATE` 的 `WHERE` 条件里：

```sql
-- 支付 SQL
update orders
set status = 'PAID',
    pay_time = now(),
    update_time = now()
where id = #{orderId}
  and user_id = #{userId}
  and status = 'PENDING_PAYMENT'
  and pay_expire_time >= now();

-- 取消 SQL
update orders
set status = 'CANCELED',
    cancel_time = now(),
    update_time = now()
where id = #{orderId}
  and user_id = #{userId}
  and status = 'PENDING_PAYMENT';
```

Java 层直接依据数据库返回的受影响行数拍板：

```java
int affected = orderMapper.payOrder(userId, orderId);
if (affected == 0) {
    throw new BusinessException("订单已超时或当前状态不可支付");
}
```

底层执行时，InnoDB 会对 `id = #{orderId}` 的聚簇索引记录加排他行锁（X Lock），两条 `UPDATE` 必然串行化执行：如果支付先抢到锁并提交，取消线程醒来后执行当前读发现 `status` 已变成 `PAID`，`affected = 0`，自然不会误回补库存；反之若取消先成功，支付线程就会拿到 `affected = 0` 并报错，彻底杜绝双重成功。

### 场景二：库存防超卖与多商品固定顺序加锁

库存扣减同样严禁“先查再扣”，必须一条条件更新原子完成：

```sql
update product_stock
set available_stock = available_stock - #{quantity},
    update_time = now()
where product_id = #{productId}
  and available_stock >= #{quantity};
```

```java
int affected = stockMapper.deduct(productId, quantity);
if (affected == 0) {
    throw new BusinessException("库存不足");
}
```

如果一笔订单同时买多个商品，扣库存前**务必先按 `productId` 升序排序**，让所有并发事务按完全一致的顺序获取行锁：

```java
List<OrderItem> items = command.items().stream()
        .sorted(Comparator.comparing(OrderItem::productId))
        .toList();
```

这里利用 `Stream.sorted(Comparator.comparing(OrderItem::productId))` 消除了“事务 A 先锁商品 1 再等商品 2，事务 B 先锁商品 2 再等商品 1”的循环等待条件，从源头把多商品下单死锁率降到极低。

## InnoDB 锁体系：行锁为什么依赖索引

InnoDB 支持多粒度锁共存（表级意向锁 `IS`/`IX` 用于快速判断表内是否有行锁，真正并发控制核心在行级锁）。最容易踩的坑在于：**InnoDB 的行锁是加在索引记录上的，而不是直接加在表数据行上的**。

看这条更新语句：

```sql
update orders
set status = 'CANCELED'
where order_no = 'NO10001';
```

如果 `order_no` 没有建索引，InnoDB 只能走主键聚簇索引全表扫描。在默认 RR 隔离级别下，扫描到的每一条记录及其间隙都会被加锁，瞬间锁住整张表！只有加上 `unique key uk_orders_order_no (order_no)` 后，再执行 `where order_no = 'NO10001' and status = 'PENDING_PAYMENT'`，锁才会精准收敛到这一条记录上。写任何 `UPDATE` / `DELETE` 前，第一反应必须是检查 `WHERE` 条件能不能命中索引。

### 记录锁、间隙锁与 Next-Key Lock

<NoteTree :nodes="[
  {
    name: 'InnoDB 核心行级锁类型（以 RR 隔离级别为例）',
    children: [
      { name: 'Record Lock（记录锁）', note: '精准锁住索引树上的单条记录本身。唯一索引等值命中已存在行时，Next-Key Lock 会退化为纯记录锁。' },
      { name: 'Gap Lock（间隙锁）', note: '锁住两条索引记录之间的开区间 (a, b)，阻止其他事务往间隙里插入新行（防止幻读）；注意间隙锁之间彼此兼容，只阻塞 INSERT。' },
      { name: 'Next-Key Lock（临键锁）', note: 'Record Lock + Gap Lock 的组合，锁住左开右闭区间 (a, b]，是 InnoDB 在 RR 模式下扫描索引时的默认加锁单位。' },
      { name: 'Insert Intention Lock（插入意向锁）', note: 'INSERT 在写入前申请的一种特殊间隙锁；若目标间隙已被其他事务加了 Gap Lock，插入会被阻塞（这也是并发插入容易触发死锁的根源之一）。' }
    ]
  }
]" />

例如超时扫描如果写成不带索引或大范围的 `select * from orders where status = 'PENDING_PAYMENT' and close_deadline_time <= now() for update;`，在 RR 下会用 Next-Key Lock 锁住大片索引区间，直接阻塞正常新订单写入。因此必须配好 `key idx_orders_status_close_deadline(status, close_deadline_time)`，并且拆成小批次扫描（`order by close_deadline_time limit 100`），或者先普通查询拿 ID，再逐条按主键条件更新。

### `SELECT ... FOR UPDATE` 什么时候该用、什么时候不该用

普通详情展示绝不要加 `FOR UPDATE`。只有当业务**必须先读出当前行，在应用层做复杂计算、多表校验或写多条关联流水，且多条 SQL 必须围绕同一行串行执行**（单条条件更新表达不了）时，才使用 `SELECT * FROM account WHERE id = #{accountId} FOR UPDATE;`。像简单的扣库存、改状态，直接一条条件 `UPDATE` 更轻更快，锁持有时间也短得多。

## 死锁排查、锁等待与长事务治理

死锁是两个或多个事务互相持有对方需要的锁并陷入循环等待（比如事务 A 锁住商品 1 等商品 2，事务 B 锁住商品 2 等商品 1）。InnoDB 内置死锁检测，发现环路后会主动挑选 Undo Log 量较小、回滚代价较低的事务作为牺牲品回滚，并向应用抛错。高并发系统里偶发死锁并不可怕，关键是要做到**能查清现场、能降低概率、能安全重试**。

### 拿死锁现场与锁等待排查

第一时间执行：

```sql
show engine innodb status;
```

直接翻到 **`LATEST DETECTED DEADLOCK`** 段落，把六项关键信息摘出来：参与死锁的两个事务、各自正在执行的 SQL、各自已持有的锁（`HOLDS THE LOCK(S)`）、各自等待的锁（`WAITING FOR THIS LOCK TO BE GRANTED`）、锁落在哪个索引上、以及 InnoDB 最终回滚了哪一个事务。同时，应用侧异常日志里务必打印业务 ID（`orderId`）、SQL 参数、线程名、`messageId` 和 `retry attempt`，否则单凭一条死锁堆栈很难复盘。

如果接口不是报死锁，而是一直卡住直到超时（`Lock wait timeout exceeded`），则属于**锁等待**。用三条命令定位持锁元凶：

```sql
-- 看活跃连接与 State（重点盯 Locked、Waiting for ...）
show full processlist;

-- 看 InnoDB 事务与锁摘要
show engine innodb status;

-- MySQL 8 精准查谁挡住了谁
select * from performance_schema.data_lock_waits;
select * from performance_schema.data_locks;
```

常见锁等待与长事务的祸根包括：事务里调远程接口、事务里跑大循环、查出大量数据慢慢处理、开启事务后异常路径没提交。长事务不仅拖长锁等待，还会堵住 Undo Log 回收、拉长 MVCC 版本链、耗尽连接池。

### 根治死锁的五板斧与安全重试

1. **固定加锁顺序**：多商品扣库存统一按 `product_id` 升序排列（`items.sort(Comparator.comparing(OrderItem::productId));`），绝不按前端传入的乱序直接更新。
2. **极力缩短事务**：剔除所有远程调用与非必要查询。
3. **补齐更新条件索引**：防止无索引全表扫描导致锁范围膨胀。
4. **大批量拆小事务**：严禁一个事务更新十万行，改按主键分页分批提交（`update ... where id > ? order by id limit 1000;`）。
5. **有限次退避重试（前提：业务幂等）**：

```java
for (int attempt = 1; attempt <= 3; attempt++) {
    try {
        orderService.cancelExpiredOrder(orderId);
        return;
    } catch (DeadlockLoserDataAccessException exception) {
        if (attempt == 3) {
            throw exception;
        }
        Thread.sleep(50L * attempt);
    }
}
```

这里捕获的 **`DeadlockLoserDataAccessException`** 是 Spring 对 MySQL 死锁错误码 `1213` 的统一封装；只有当被调用的方法本身具备**幂等性**（重试不会重复发券、重复加积分或重复回补库存）时，才允许套用这段重试逻辑。

## Spring `@Transactional` 三个高频失效坑

懂了数据库事务，还得防着 Spring 代理层把事务“悄悄弄没了”：

### 1. 同类自调用绕过 AOP 代理

```java
public void outer() {
    inner(); // 实际是 this.inner()，直接调用原始对象，根本没经过 Spring 事务代理！
}

@Transactional
public void inner() {
    ...
}
```

Spring 声明式事务底层靠动态代理织入 `TransactionInterceptor`。在同一个类里直接调用 `inner()` 相当于 `this.inner()`，完全绕开了代理对象，注解形同虚设。解法是把 `inner()` 拆到另一个独立 Service Bean 里，或者注入自身代理 / 使用 `TransactionTemplate` 编程式事务。

### 2. `try-catch` 吞掉异常导致误提交

```java
@Transactional
public void createOrder() {
    try {
        orderMapper.insert(...);
    } catch (Exception exception) {
        log.error("创建失败", exception);
        // 异常被吞掉，TransactionInterceptor 以为方法正常返回，直接 COMMIT！
    }
}
```

捕获异常记录日志后必须重新抛出（或手动调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()` 标记回滚）。

### 3. 漏写 `rollbackFor = Exception.class`

Spring 默认回滚规则只认 `RuntimeException` 和 `Error`，抛出受检异常（Checked Exception）时默认会提交事务。统一养成习惯写全 `@Transactional(rollbackFor = Exception.class)`。

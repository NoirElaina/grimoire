---
title: Spring 事务传播行为
sidebarTitle: 事务传播行为
---

# Spring 事务传播行为

单看一个 `@Transactional` 方法很简单，真正让人头疼的是嵌套调用：当事务方法 A 调用了另一个同样标有 `@Transactional` 的方法 B 时，B 究竟应该合并进 A 的事务同生共死，还是另起炉灶独立提交，或者干脆要求当前绝不能有事务？Spring 的七种**事务传播行为（`Propagation`）**正是用来精确回答这个问题的。

## 七种传播行为全景对照

Spring 在 `org.springframework.transaction.annotation.Propagation` 枚举中定义了七种传播模式，按“当前是否存在外层事务”时的表现，可以分为三大阵营：

| 传播行为 | 外层**存在**事务时 | 外层**不存在**事务时 | 核心工程定位 |
| --- | --- | --- | --- |
| `REQUIRED`（默认） | 加入外层事务（共用同一连接） | 新建一个事务 | 绝大多数“同成功、同回滚”的主业务流程 |
| `REQUIRES_NEW` | **挂起**外层事务，新建独立事务 | 新建一个事务 | 审计日志、失败记录、重试任务等不受主事务回滚影响的记录 |
| `NESTED` | 在外层事务内创建 JDBC **保存点（Savepoint）** | 新建一个事务 | 批量处理中单条失败局部回滚，外层仍可继续提交 |
| `MANDATORY` | 加入外层事务 | 直接抛出 `IllegalTransactionStateException` | 强制要求底层写方法只能在已有业务事务内被调用 |
| `SUPPORTS` | 加入外层事务 | 以非事务方式执行 | 只读查询（有事务保持同一快照，无事务不占事务开销） |
| `NOT_SUPPORTED` | **挂起**外层事务，以非事务方式执行 | 以非事务方式执行 | 避免慢查询或外部调用拖长外层数据库事务 |
| `NEVER` | 直接抛出 `IllegalTransactionStateException` | 以非事务方式执行 | 明确禁止在任何事务上下文中被调用的慢操作 |

## 高频核心传播行为的底层机制与实战

### `REQUIRED`：默认且最稳妥的全局一致

当 `createOrder()` 调用 `stockService.decrease()` 且两者都是 `REQUIRED` 时，Spring 会通过 `TransactionSynchronizationManager` 检查当前线程的 [Java ThreadLocal](/notes/java-backend/threadlocal) 中是否已经绑定了数据库连接 `ConnectionHolder`。外层 `createOrder()` 开启物理事务 T1 并绑定连接，内层 `decrease()` 发现已有活跃事务便直接复用同一条连接。任一方法抛出触发回滚的异常，整条链路都会把当前事务标记为 `rollback-only`，最终 T1 整体回滚。

这里有个隐蔽细节：**如果内层 `REQUIRED` 方法抛了异常，即使外层用 `try-catch` 把这个异常吞掉了，外层在提交时依然会抛出 `UnexpectedRollbackException` 并强制回滚**。因为内层退出前已经在共享的物理事务上打上了全局回滚标记。

### `REQUIRES_NEW`：挂起与独立物理连接

当主订单创建失败需要回滚，但审计流水或错误日志必须落盘保留时，可以在审计方法上使用 `REQUIRES_NEW`：

```java
@Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
public void recordCreateOrder(Long orderId) {
    auditLogMapper.insert(buildAuditLog(orderId));
}
```

底层机制非常值得了解：当 `PlatformTransactionManager` 遇到 `REQUIRES_NEW` 且外层已有事务 T1 时，它会调用 `suspend()` 把当前线程 `ThreadLocal` 里绑定的 T1 连接与同步器打包成一个 **`SuspendedResourcesHolder`** 暂存起来，然后从连接池**再申请一条全新的物理数据库连接**开启独立事务 T2。T2 独立提交或回滚后，释放第二条连接，再通过 `resume()` 把 T1 的资源放回 `ThreadLocal` 继续执行。

理解了这个底层动作，就能避开 `REQUIRES_NEW` 的两个致命线上坑：
- **连接池耗尽死锁**：一个请求同时占着两条数据库连接（T1 挂着不放，T2 又去池里借一条）。如果连接池大小为 10，同时进来 10 个并发请求全部拿到 T1，接着同时去借 T2，10 个线程就会互相死等连接池释放，彻底卡死！
- **行锁自死锁**：如果外层 T1 修改了某行记录持有了 InnoDB 排他锁且尚未提交，内层 `REQUIRES_NEW` 的 T2 又去修改同一行，T2 会无限等待 T1 释放锁，而 T1 又在等 T2 返回，立刻触发数据库锁等待超时或死锁。

### `NESTED`：基于数据库 Savepoint 的局部回滚

与 `REQUIRES_NEW` 另开一条独立物理连接不同，`NESTED` 依然**复用外层事务的同一条物理连接**，只是在进入内层方法前向数据库发送一条 `SAVEPOINT savepoint_1` 指令：

```java
@Transactional(rollbackFor = Exception.class)
public void importProducts(List<ProductImportRow> rows) {
    for (ProductImportRow row : rows) {
        try {
            productImportItemService.importOne(row); // 内层标注 Propagation.NESTED
        } catch (BizException ex) {
            importErrorMapper.insert(buildError(row, ex)); // 捕获内层失败，记录错误行，外层继续
        }
    }
}
```

内层失败时，Spring 执行 `ROLLBACK TO SAVEPOINT` 仅撤销内层修改，外层 `catch` 住异常后仍可正常提交其余成功的数据；反之如果外层最终回滚，内层即便之前成功了也会跟着整个物理事务一起回滚（这与 `REQUIRES_NEW` 独立提交完全不同）。需要注意的是，`NESTED` 强依赖底层事务管理器和 JDBC 驱动对 `Savepoint` 的支持（如 `DataSourceTransactionManager` 支持，部分 JPA/JTA 场景不支持），上线前务必写集成测试验证。如果批量导入本身允许每条彻底独立提交，拆成异步任务或逐条开启独立事务往往更可控。

### 其他四种辅助传播模式

- **`MANDATORY`**：适合作为底层核心扣减方法（如 `decreaseStock`）的防呆护栏，确保绝不会被调用方在无事务环境下裸调，但不要滥用以免降低组件复用度。
- **`SUPPORTS`**：常见于 `@Transactional(propagation = Propagation.SUPPORTS, readOnly = true)` 的只读查询。需留意无事务执行时每条 SQL 会各自自动提交，连续查两张表之间不保证处于同一个 MVCC 一致性读视图。
- **`NOT_SUPPORTED` 与 `NEVER`**：用来隔离或禁止事务内执行耗时极长的外部调用或报表计算。不过从代码整洁度来看，**更推荐在架构上直接把外部 RPC/HTTP 调用挪到事务开启之前或提交之后**，而不是在事务里嵌套一个 `NOT_SUPPORTED` 把调用链绕来绕去。

## 传播行为同样受制于代理边界

与 [Spring 事务回滚规则](/notes/java-backend/transactional-rollback) 一样，所有传播行为都是由 Spring AOP 事务拦截器在方法入口织入的。如果在同一个 `OrderService` 类内部直接调用 `this.saveAuditLog()`，即使 `saveAuditLog()` 上写了 `Propagation.REQUIRES_NEW`，由于没有经过代理对象，传播行为根本不会生效，审计日志照样会跟着主事务一起回滚。务必将需要不同传播语义的方法抽离到独立的 `AuditLogService` 中，通过 Spring 注入的代理对象发起跨 Bean 调用。

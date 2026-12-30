---
title: Spring 事务失效场景
sidebarTitle: 事务失效场景
---

# Spring 事务失效场景

线上数据一致性事故里，最让人后背发凉的一类现象是：代码里明明清清楚楚贴着 `@Transactional`，结果业务报错后，前半段插表数据依然稳稳躺在了数据库里，根本没回滚。Spring 声明式事务的本质是 **AOP 动态代理 + `ThreadLocal` 绑定数据库连接 + 异常捕获决策回滚**。只要这三条底层支柱里的任何一条断了，事务就会静默失效。

## 九大高频事务失效场景全景

| 失效场景 | 底层断裂环节 | 典型表象与根治手段 |
| --- | --- | --- |
| 同类内部自调用 | 绕过 AOP 动态代理 | `this.createUser()` 直接调原始对象；拆到外部 Bean 或用代理调用 |
| 异常被 `catch` 吞掉 | 拦截器未捕获到异常 | 方法正常返回导致提交；重新抛出异常或标记 `setRollbackOnly()` |
| 受检异常未配 `rollbackFor` | 默认仅回滚 `RuntimeException` / `Error` | 抛出 `IOException` 等受检异常时直接提交；显式配 `rollbackFor = Exception.class` |
| `private` / `final` / `static` 方法 | 代理无法继承或重写拦截 | CGLIB 无法覆盖 `final`/`private`；事务入口一律声明为 `public` 非 `final` |
| 手动 `new` 对象而非容器管理 | 对象根本没有生成代理 | `new OrderService().create()` 裸跑；一律通过 Spring 依赖注入获取 Bean |
| 存储引擎不支持事务 | 数据库底层不支持 | MySQL 表误用 MyISAM；建表强制指定 `ENGINE=InnoDB` |
| 事务内新开异步线程 | `ThreadLocal` 连接无法跨线程 | `CompletableFuture.runAsync` 走独立连接提交；改用 `afterCommit` / Outbox |
| 多数据源选错事务管理器 | 事务未绑定到目标数据源 | 默认管理器管不住第二库；显式指定 `transactionManager = "..."` |
| 误把外部副作用当事务一部分 | 本地事务只管 JDBC 连接 | DB 回滚但 MQ/Redis/HTTP 已发出；剥离副作用至提交后或 Outbox |

## 逐类拆解与修正方案

### 1. 同类内部自调用与方法可见性

这是发生率最高的一类失效。当 `UserService.register()` 直接调用本类的 `createUser()` 时，等价于 `this.createUser()`，调用的是原始目标对象而非代理对象，[Spring AOP](/notes/java-backend/spring-aop) 拦截器链压根没机会介入。同理，如果把 `@Transactional` 贴在 `private`、`static` 或 `final` 方法上，或者直接 `new OrderService(orderMapper)` 绕开 Spring 容器，事务增强都不会生效。

修正方式非常纯粹：所有事务边界方法必须是 Spring 托管 Bean 上的 **`public` 非 `final` 方法**，且由外部应用服务（如 `UserApplicationService`）通过注入的代理对象发起调用，不要指望同类内部互调触发事务。

### 2. 吞掉异常与受检异常回滚规则

在事务方法内写 `try-catch` 打印日志却忘了 `throw ex;`，事务拦截器看到方法正常结束，就会老老实实执行 `COMMIT`。如果因为历史接口契约实在无法向外抛异常，只能退而求其次调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()` 手动标记只回滚，但这种强耦合写法应尽量少用。

另一类常见遗漏是受检异常（如文件导入时抛出 `IOException`）：Spring 默认只回滚 `RuntimeException` 和 `Error`，因此工程里要么让业务异常统一继承 `RuntimeException`，要么在所有写事务入口统一显式声明 `@Transactional(rollbackFor = Exception.class)`（完整匹配规则见 [Spring 事务回滚规则](/notes/java-backend/transactional-rollback)）。

### 3. 跨线程异步与多数据源错配

Spring 事务依托 `TransactionSynchronizationManager` 把当前数据库连接存放在线程私有的 `ThreadLocal` 里。如果在事务方法里顺手丢了一个异步任务：

```java
@Transactional(rollbackFor = Exception.class)
public void createOrder(CreateOrderCommand command) {
    orderMapper.insert(order);
    CompletableFuture.runAsync(() -> stockMapper.decrease(command.skuId(), command.count()));
    throw new BizException(ErrorCode.SYSTEM_ERROR);
}
```

主线程抛出异常回滚了订单插入，但异步线程池里的工作线程拿到的是另一条独立连接，库存扣减早已自动提交，立刻造成严重账务不一致。**同一事务内的数据库写入绝不能拆到异步线程中执行**；确需异步化的下游通知，必须等本地事务提交成功后再触发。

在多数据源项目里，务必显式指定 `@Transactional(transactionManager = "orderTransactionManager", rollbackFor = Exception.class)`，防止写库操作跑在了另一个事务管理器下。并且要清醒认识到：单个 `@Transactional` 永远无法保证跨两个独立数据库的强一致回滚，跨库一致性必须依靠业务拆分、MQ + Outbox 最终一致或分布式事务方案解决。

### 4. 存储引擎与不可回滚的外部副作用

排查完 Java 代码后如果还是不回滚，一定要去数据库核对一下表引擎：执行 `show table status where name = 'order_info';`，确认 `Engine = InnoDB`（MyISAM 完全不支持事务）。

此外，不要把 RabbitMQ 发消息、Redis 写缓存、HTTP 调第三方接口、发短信和写本地文件塞在事务中间指望它们跟着回滚。数据库回滚了，发出去的消息和 HTTP 请求已经覆水难收。这类动作的正确归宿是 `afterCommit` 回调或本地消息表（详见 [本地事务与外部副作用](/notes/java-backend/transaction-outbox-side-effects)）。

## 如何快速验证事务是否真的生效

排查事务失效不要靠肉眼猜，用两步实证立刻就能水落石出：

第一步，在本地或测试环境打开事务调试日志：

```yaml
logging:
  level:
    org.springframework.transaction: DEBUG
```

观察日志里是否真实打印了 `Creating new transaction with name [...]`、`Participating in existing transaction` 以及 `Initiating transaction rollback`。如果压根没看到开启事务的日志，说明代理根本没生效（自调用、非 Bean 或可见性问题）。

第二步，写一个最小回滚集成测试：在目标事务方法内插一条测试数据后主动抛出异常，执行完毕去数据库查表确认记录确实不存在。能用自动化测试守住的底线，绝不留到线上碰运气。

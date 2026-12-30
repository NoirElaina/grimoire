---
title: Spring 事务回滚规则
sidebarTitle: Spring 事务回滚
---

# Spring 事务回滚规则

在 Spring 业务代码里，写得最多的一行注解大概就是 `@Transactional(rollbackFor = Exception.class)`。很多人以为加上 `rollbackFor = Exception.class` 是“让事务生效”，其实这是个常见误解——它的真正作用是修正一条历史遗留的默认规则：**Spring 声明式事务默认只对非受检异常（`RuntimeException` 和 `Error`）回滚，遇到受检异常（Checked Exception）默认直接提交**。

## 为什么 Spring 默认不回滚受检异常

走进 Spring 事务拦截器 `TransactionInterceptor` 底层的 `RuleBasedTransactionAttribute.rollbackOn(Throwable ex)`，可以看到默认判断极其直接：只有 `ex instanceof RuntimeException || ex instanceof Error` 才返回 `true`。

这套设计源自早期 Java 与 EJB 规范的哲学：受检异常（如 `FileNotFoundException`、`ParseException`）被视为调用方可以预期、可以局部恢复的业务分支，并不必然意味着数据库事务失败；而 `RuntimeException` 和 `Error` 则代表不可预期的程序或系统错误，必须立刻回滚。但在现代后端工程里，很多自定义业务受检异常或 `IOException`、`SQLException` 一旦发生，整个业务动作其实已经彻底失败了，如果不显式加上 `rollbackFor = Exception.class`，前面已经执行的插表、冻结余额就会在方法抛出受检异常后被悄无声息地提交。

```java
@Service
public class OrderService {

    private final OrderRepository orderRepository;
    private final AccountRepository accountRepository;

    public OrderService(OrderRepository orderRepository, AccountRepository accountRepository) {
        this.orderRepository = orderRepository;
        this.accountRepository = accountRepository;
    }

    @Transactional(rollbackFor = Exception.class)
    public void createOrder(CreateOrderCommand command) throws Exception {
        orderRepository.save(command.toOrder());
        accountRepository.freezeBalance(command.userId(), command.amount());

        if (command.amount().compareTo(BigDecimal.ZERO) <= 0) {
            throw new Exception("订单金额必须大于 0"); // 受检异常，因配置了 rollbackFor 而触发整体回滚
        }
    }
}
```

## `rollbackFor` 与 `noRollbackFor` 的匹配精度

`rollbackFor = Exception.class` 会匹配 `Exception` 本身及其所有子类（包括 `IOException`、`SQLException`、自定义受检异常以及所有 `RuntimeException`）。虽然 `Error` 不是 `Exception` 的子类，但 Spring 默认本来就会回滚 `Error`，因此没必要写 `rollbackFor = Throwable.class`，以免把严重 JVM 错误和普通业务异常混为一谈。

如果希望“绝大多数异常都回滚，但唯独某个特定业务异常保留前面写入的审计流水”，可以同时配置 `noRollbackFor`：

```java
@Transactional(
        rollbackFor = Exception.class,
        noRollbackFor = InsufficientStockException.class
)
public void createOrder(CreateOrderCommand command) throws Exception {
    auditRepository.save(command.toAuditLog());
    stockService.check(command.skuId(), command.quantity());
}
```

当 `RuleBasedTransactionAttribute` 同时存在多条规则时，它遵循**继承深度最近者胜出**的原则：`InsufficientStockException` 比宽泛的 `Exception` 更具体，因此抛出它时会命中 `noRollbackFor` 不回滚。

另外，切忌使用字符串形式的 `rollbackForClassName = "OrderCreateException"`。字符串规则底层做的是类名子串模式匹配，类似 `OrderCreateExceptionV2` 或内部类 `OrderCreateException$Nested` 都会被误伤，且 IDE 重构改名时不会联动更新。始终使用强类型的 `Class` 对象。

## 划清事务边界：一个完整业务动作对应一个事务

事务注解应当贴在 Service 层代表“完整业务用例”的 `public` 方法上——例如创建订单、支付成功回调处理、取消订单、审核通过、发起退款。不要把事务拆得支离破碎（给每个单表小方法各自贴一个 `@Transactional`），否则调用链一复杂，根本看不出这次业务动作究竟是整体提交还是局部回滚。

对于纯查询方法，不需要配置 `rollbackFor`，直接写 `@Transactional(readOnly = true)` 即可。`readOnly = true` 会向事务管理器和 JDBC 驱动传递只读提示，在读写分离架构中还可作为路由到从库的信号，在 Hibernate/JPA 中也能跳过脏检查提升性能。如果项目的异常体系已经非常规范（所有业务异常统一继承自 `RuntimeException`，如 `BizException`），或者想精确控制回滚范围，也可以明确指向自定义的业务异常基类。

## 决定回滚是否真正触发的六道防线

哪怕方法上工工整整写了 `@Transactional(rollbackFor = Exception.class)`，以下任意一条没守住，回滚依然会落空（更全面的排查清单见 [Spring 事务失效场景](/notes/java-backend/transaction-failure-scenarios)）：

1. **绝不能在事务内吞掉异常**：事务切面是靠“捕获从目标方法抛出的异常”才决定回滚的。如果在方法里 `try { ... } catch (Exception ex) { log.error(...); }` 却不重新抛出，方法正常返回，Spring 会直接提交事务。若确有特殊框架要求必须返回统一结果对象而不能向外抛异常，只能调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()` 手动标记当前事务只回滚，但这会让业务代码与 Spring API 强耦合，非必要不推荐。
2. **必须经过 Spring 动态代理且为 `public` 方法**：同类内部 `this.createOrder()` 自调用、直接 `new OrderService()` 创建的对象，以及 `private` / `final` 方法，都会绕过 [Spring AOP](/notes/java-backend/spring-aop) 代理导致事务彻底失效。遇到内部调用需求，应把事务方法拆到另一个独立 Service 中由外部注入调用。
3. **存储引擎必须支持事务**：MySQL 表若误建成 MyISAM，Spring 再怎么发 `ROLLBACK` 指令也无法回滚。
4. **多数据源必须显式指定 `transactionManager`**：例如 `@Transactional(transactionManager = "orderTransactionManager", rollbackFor = Exception.class)`。不指定时可能绑定到默认数据源的事务管理器，导致另一库的 SQL 根本不在当前事务里。跨库强一致已经超出本地事务范畴，需用最终一致或分布式事务方案。
5. **新开的异步线程不会加入当前事务**：Spring 事务上下文（数据库连接 `ConnectionHolder`）是通过 `TransactionSynchronizationManager` 绑定在当前线程的 `ThreadLocal` 上的。在事务方法里调用 `CompletableFuture.runAsync(...)` 写库，子线程用的是另一条独立连接，主线程回滚绝不会回滚子线程已经提交的数据。
6. **事务只管数据库，管不了外部副作用**：已经发出去的短信、投递到 RabbitMQ 的消息、写入 Redis 的缓存、调用第三方支付的 HTTP 请求和本地文件写入，都不会随着数据库 `ROLLBACK` 撤回。这类不可回滚动作必须借助 `afterCommit` 钩子或 Outbox 模式剥离到事务提交之后执行（详见 [本地事务与外部副作用](/notes/java-backend/transaction-outbox-side-effects)）。

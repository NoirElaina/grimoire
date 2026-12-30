---
title: MySQL 与 Java 后端
sidebarTitle: Java 后端接入
---

# MySQL 与 Java 后端

SQL 写得再漂亮，落到 Java 工程里如果连接池配错、时区偏移、事务失效、异常直接透传给前端、或者缓存和 MQ 在事务提交前就提前触发，线上一样会出大事故。这篇笔记把 Spring Boot + MyBatis + HikariCP + Flyway 接入 MySQL 的整条工程边界拆清楚。

## 连接池与 JDBC URL 配置

Spring Boot 默认内置 **HikariCP** 连接池。它之所以比老牌连接池快，核心在于内部使用无锁并发容器 `ConcurrentBag`（优先复用当前线程刚归还的 `ThreadLocal` 连接，大幅减少锁竞争）以及字节码精简代理。

```yaml
spring:
  datasource:
    url: jdbc:mysql://localhost:3306/flashmart?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai
    username: root
    password: your-password
    hikari:
      maximum-pool-size: 20
      minimum-idle: 5
      connection-timeout: 3000
      idle-timeout: 600000
      max-lifetime: 1800000
```

| 参数 | 含义与底层考量 |
| --- | --- |
| `maximum-pool-size` | 连接池允许的最大物理连接数。绝不要盲目调大——SQL 慢或事务长时，调大连接池只会把更多并发请求同时压向数据库导致 CPU 打满雪崩 |
| `minimum-idle` | 池内保持的最小空闲连接数，防止流量突增时临时建连触发 TCP + MySQL 认证延迟 |
| `connection-timeout` | 业务线程等待借出连接的最长时间（3000ms）。超时立刻抛 `SQLTransientConnectionException`，实现快速失败 |
| `idle-timeout` | 超出 `minimum-idle` 的空闲连接存活超过 10 分钟后被回收 |
| `max-lifetime` | 单条连接最大存活时间（30 分钟），**必须略小于 MySQL 服务端的 `wait_timeout`**，避免拿到服务端已单方面断开的“僵尸连接” |

JDBC URL 里有三个参数不要省：`useUnicode=true`、`characterEncoding=utf8`（MySQL 8 驱动会自动映射到 `utf8mb4`）以及 **`serverTimezone=Asia/Shanghai`**。线上极容易踩“数据库存的时间、Java `LocalDateTime` 和前端展示相差 8 小时”的坑，根治做法是全链路统一：**数据库字段用 `datetime`、Java 实体用 `LocalDateTime`、接口序列化格式统一、操作系统与数据库时区统一为 `Asia/Shanghai`**。

## MyBatis 分层、Wrapper 与 XML 的取舍

标准调用链路是 **`Controller -> Service -> Mapper -> XML`**。Mapper 接口不只是声明方法签名，它的 Javadoc 应该写清楚业务语义、依赖索引、并发条件和受影响行数（`affected`）的含义：

```java
public interface OrderMapper {

    /**
     * 根据用户和订单 ID 查询订单详情。
     */
    OrderDetailVO selectOrderDetail(@Param("userId") Long userId,
                                    @Param("orderId") Long orderId);

    /**
     * 支付订单。
     *
     * <p>并发控制：只有待支付且未过期订单才能更新成功。</p>
     * <p>返回值：1 表示支付状态更新成功，0 表示订单状态已变化或已过期。</p>
     * <p>索引：通过主键 id 定位订单。</p>
     */
    int payOrder(@Param("userId") Long userId,
                 @Param("orderId") Long orderId);
}
```

这里的 **`@Param`** 注解会被 MyBatis 的 `ParamNameResolver` 解析，把多参数封装成以注解值为 Key 的 `ParamMap`，确保 XML 里可以稳定用 `#{orderId}`、`#{userId}` 取值；XML 里的 `#{...}` 会被编译成 JDBC `PreparedStatement` 占位符 `?`，彻底防止 SQL 注入：

```xml
<update id="payOrder">
    update orders
    set status = 'PAID',
        pay_time = now(),
        update_time = now()
    where id = #{orderId}
      and user_id = #{userId}
      and status = 'PENDING_PAYMENT'
      and pay_expire_time >= now()
</update>
```

### Wrapper 还是 XML？划清边界

MyBatis-Plus 提供了 **`Wrappers`** 工厂类和 **`LambdaQueryWrapper<T>`**，后者通过解析 Java 方法引用的 `SerializedLambda` 自动提取数据库列名，编译期就能防拼写错误，非常适合简单单表 CRUD 与排序：

```java
LambdaQueryWrapper<OrderEntity> wrapper = Wrappers.lambdaQuery(OrderEntity.class)
        .eq(OrderEntity::getUserId, userId)
        .eq(OrderEntity::getStatus, OrderStatus.PENDING_PAYMENT)
        .orderByDesc(OrderEntity::getCreateTime)
        .last("limit 20");
```

（注意 `.last(...)` 是直接拼接原生 SQL，**绝不能拼接用户外部入参**，否则会引入 SQL 注入。）

一旦遇到多条件动态组合、`JOIN`、聚合统计、自定义返回列或需要做 `EXPLAIN` 精细调优的 SQL，必须果断放进 XML，不要用二十行 Wrapper 链式调用硬拼：

```xml
<select id="selectAdminOrderPage" resultType="OrderListVO">
    select
        o.id,
        o.order_no,
        o.user_id,
        o.status,
        o.payable_amount,
        o.create_time
    from orders o
    where 1 = 1
    <if test="query.status != null">
        and o.status = #{query.status}
    </if>
    <if test="query.startTime != null">
        and o.create_time &gt;= #{query.startTime}
    </if>
    <if test="query.endTime != null">
        and o.create_time &lt; #{query.endTime}
    </if>
    order by o.create_time desc
</select>
```

## 事务边界、返回值校验与异常翻译

### 事务收口在 Service 层

```java
@Service
@RequiredArgsConstructor
public class OrderServiceImpl implements OrderService {

    private final OrderMapper orderMapper;
    private final StockMapper stockMapper;

    @Override
    @Transactional(rollbackFor = Exception.class)
    public Long createOrder(CreateOrderCommand command) {
        Long orderId = orderMapper.insertOrder(command);
        stockMapper.deductStock(command.items());
        return orderId;
    }
}
```

这里三个注解配合得非常紧凑：**`@Service`** 将类交给 Spring 容器并生成代理；Lombok 的 **`@RequiredArgsConstructor`** 自动为所有 `final` 字段生成构造器实现构造器注入（比字段 `@Autowired` 更利于单元测试和不可变性）；**`@Transactional(rollbackFor = Exception.class)`** 声明事务边界并确保任何 `Exception` 都触发回滚。

绝不要在 Controller 或 Mapper 上开事务，也必须避开 Spring 事务五大经典失效场景：**同类内部自调用（绕过代理）、方法不是 `public`、异常被 `catch` 吞掉未重新抛出、抛出受检异常但未写 `rollbackFor = Exception.class`、类本身未被 Spring 容器托管**。

### 条件更新必须校验影响行数

对状态机和库存扣减这类条件更新来说，Mapper 返回的 `int affected` 就是数据库给出的并发裁决结果，千万不能只调不看返回值：

```java
int affected = orderMapper.payOrder(userId, orderId);
if (affected == 0) {
    throw new BusinessException("订单已超时或当前状态不可支付");
}

int stockAffected = stockMapper.deduct(productId, quantity);
if (stockAffected == 0) {
    throw new BusinessException("库存不足");
}
```

### 数据库异常翻译成业务语义

绝不能把原生 `SQLException` 或堆栈信息原样抛给前端。Spring 的 JDBC 异常体系已经帮我们把底层 MySQL 错误码翻译成了标准数据访问异常，业务层只需精准捕获并转成业务提示（日志里保留技术堆栈，响应里给用户可读提示）：

```java
// 唯一键冲突：MySQL 1062 -> Spring DuplicateKeyException
try {
    userMapper.insert(user);
} catch (DuplicateKeyException exception) {
    throw new BusinessException("手机号已被注册");
}

// 死锁回滚：MySQL 1213 -> Spring DeadlockLoserDataAccessException
try {
    orderService.cancelOrder(command);
} catch (DeadlockLoserDataAccessException exception) {
    throw new BusinessException("系统繁忙，请稍后重试");
}
```

## 游标分页、批量分批与生产 SQL 日志

### 用游标分页替代深翻页

普通小分页 `limit #{offset}, #{size}` 在数据量大、用户翻到第 10000 页时会扫描并丢弃海量行。面向 C 端和滚动加载的接口，直接设计游标分页 SQL（配合 `idx_orders_user_time(user_id, create_time)`）：

```sql
select id, order_no, status, create_time
from orders
where user_id = #{userId}
  and create_time < #{lastCreateTime}
order by create_time desc
limit #{size}
```

Java 17+ 可以用简洁不可变的 **`record`** 类型定义请求与响应 DTO（自动生成构造器、访问器、`equals`/`hashCode`/`toString`）：

```java
public record CursorPageRequest(
        LocalDateTime lastCreateTime,
        Integer size
) {
}

public record CursorPageResponse<T>(
        List<T> records,
        LocalDateTime nextCursor,
        boolean hasMore
) {
}
```

### 批量插入必须限制单批大小

MyBatis XML 里用 `<foreach>` 生成多值 `INSERT` 能把几百次网络往返合并为一次：

```xml
<insert id="batchInsert">
    insert into order_items (
        order_id, product_id, product_name, quantity, unit_price, create_time
    )
    values
    <foreach collection="items" item="item" separator=",">
        (
            #{orderId},
            #{item.productId},
            #{item.productName},
            #{item.quantity},
            #{item.unitPrice},
            now()
        )
    </foreach>
</insert>
```

但千万不要一次塞几十万行——不仅会撑爆 MySQL 的 `max_allowed_packet` 报文上限，还会产生超大事务锁住大量行和 Binlog 缓冲区。用 Guava 的 **`Lists.partition(items, 500)`** 按每批 500 条切分后循环写入，既快又可控：

```java
for (List<OrderItem> batch : Lists.partition(items, 500)) {
    orderItemMapper.batchInsert(orderId, batch);
}
```

### 生产环境不要全量打印 SQL 日志

开发环境打开 MyBatis SQL 日志方便调试，但生产环境绝不能全量打印所有 SQL 和参数：一是磁盘日志量瞬间爆炸、拖慢接口，二是参数里往往包含手机号、收货地址、Token 等敏感隐私。生产可观测性应依靠 **MySQL 慢查询日志 + APM 链路监控 + 关键业务埋点**，日志里保留接口名、业务 ID、耗时、异常与 `traceId` 即可。

## 用 Flyway 管理数据库结构演进

代码和表结构必须同步版本化，绝不能改了 Java 实体类却忘记交 SQL，或者手动连生产库改完表不留痕。引入 **Flyway** 后，它会在库里自动维护一张 `flyway_schema_history` 元数据表，应用启动时按版本号顺序自动执行未跑过的迁移脚本并校验 MD5 防止篡改。

例如实体新增 `private LocalDateTime payExpireTime;`，就在 `src/main/resources/db/migration/` 下配一条 `V3__add_order_payment_deadlines.sql`（遵循“加可空列 -> 回填 -> 改非空”三步安全法）：

```sql
alter table orders
    add column pay_expire_time datetime null;

update orders
set pay_expire_time = date_add(create_time, interval 15 minute)
where pay_expire_time is null;

alter table orders
    modify column pay_expire_time datetime not null;
```

## MySQL 与 Redis / MQ 的提交后一致性边界

不管是删 Redis 缓存还是发 RabbitMQ 事件，有一条铁律绝对不能破：**外部副作用必须发生在 MySQL 本地事务真正 `COMMIT` 之后**。

如果在事务还没提交时就提前删缓存或发 MQ，一旦事务后续抛异常回滚，或者在提交前瞬间有其他请求读到旧数据库并回填缓存、消费者提前收到消息却查不到尚未提交的订单，系统就会立刻陷入数据不一致。

在 Spring 事务方法里，可以借助 **`TransactionSynchronizationManager.registerSynchronization(...)`** 注册一个 **`TransactionSynchronization`** 回调，将动作挂载到当前线程的事务同步器里，由 Spring 事务管理器在底层 JDBC `commit()` 成功后统一回调 `afterCommit()`：

```java
// 1. 事务提交后再删除 Redis 缓存（Cache-Aside 写路径）
@Transactional(rollbackFor = Exception.class)
public void updateProduct(UpdateProductCommand command) {
    productMapper.updateById(command.toEntity());

    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            redisTemplate.delete(ProductCacheKey.detail(command.productId()));
        }
    });
}

// 2. 事务提交后再发送 MQ 事件（轻量学习/非强一致链路）
TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
    @Override
    public void afterCommit() {
        rabbitTemplate.convertAndSend(exchange, routingKey, event);
    }
});
```

对于核心交易链路（不允许因 `afterCommit()` 执行瞬间 JVM 宕机或 MQ 断网而丢消息），生产标准方案是**本地消息表（Outbox）**：在同一个 MySQL 事务内同时写业务表和 `message_outbox` 表 -> 后台定时轮询或 Binlog 监听投递到 MQ -> 收到 Broker 的 Publisher Confirm 后再把 Outbox 标记为 `SENT`。始终记住：**MySQL 是最终事实，MQ 只是异步传播通道**。

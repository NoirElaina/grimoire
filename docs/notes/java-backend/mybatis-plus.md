---
title: MyBatis-Plus 使用笔记
sidebarTitle: MyBatis-Plus
---

# MyBatis-Plus 使用笔记

在打牢 [MyBatis 核心地基](/notes/java-backend/mybatis-core) 之后，MyBatis-Plus（简称 MP）能帮我们消灭 80% 的单表 CRUD 样板 SQL。但用好 MP 的关键在于克制：把单表常规操作交给它提效，把复杂关联与统计交回 XML，同时把分页、防全表误删、乐观锁、逻辑删除和分层隔离这些容易线上翻车的开关提前配齐。

## 依赖选型与基础配置

接入 MP 时最容易踩的坑是 starter 版本与 Spring Boot 大版本不匹配，以及 3.5.9+ 分页解析器拆分问题：

- **Spring Boot 3.x** 引入 `com.baomidou:mybatis-plus-spring-boot3-starter`，**Spring Boot 2.x** 引入 `com.baomidou:mybatis-plus-boot-starter`。**切忌同时再手动引入 `mybatis-spring-boot-starter`**，否则会直接引发 MyBatis 自动配置与版本冲突。
- **MP `3.5.9+` 分页必补依赖**：从 3.5.9 开始，分页与防全表插件依赖的 JSqlParser 被拆成了独立模块，必须额外引入 `com.baomidou:mybatis-plus-jsqlparser`（老旧 JDK 8 环境如遇不兼容可换用 `mybatis-plus-jsqlparser-4.9`），版本统一交给父工程或 `mybatis-plus-bom` 管理。

在启动类或配置类上通过 `@MapperScan("com.example.order.mapper")` 指定扫描包路径，`application.yml` 保持清爽基线：

```yaml
mybatis-plus:
  mapper-locations: classpath*:/mapper/**/*.xml
  type-aliases-package: com.example.order.entity
  configuration:
    map-underscore-to-camel-case: true
    # log-impl: org.apache.ibatis.logging.stdout.StdOutImpl  # 仅限本地调试，生产严禁开启标准输出
  global-config:
    db-config:
      id-type: assign_id
      logic-delete-field: deleted
      logic-delete-value: 1
      logic-not-delete-value: 0
```

模块内部遵循清晰的职责划分（完整的对象隔离规范见 [Java 后端分层与 DTO](/notes/java-backend/layering-dto)）：

<NoteTree :nodes="[
  {
    name: 'com.example.order',
    tag: '业务模块',
    children: [
      { name: 'controller/', note: '仅接收 Request DTO 并返回 VO，绝不直接接收或返回 Entity' },
      { name: 'service/ & service/impl/', note: '承接业务语义方法与事务边界，不当万能 DAO 套壳' },
      { name: 'mapper/', note: '继承 BaseMapper，自定义复杂查询方法并写明原因注释' },
      { name: 'entity/', note: '严格映射表结构，声明主键、自动填充、逻辑删除与乐观锁' },
      { name: 'dto/ & vo/', note: '隔离外部请求参数与响应视图' },
      { name: 'config/MybatisPlusConfig.java', note: '集中注册分页、乐观锁、防全表更新插件与填充器' }
    ]
  }
]" />

## Entity 建模、自动填充、逻辑删除与乐观锁

一张规范的业务表实体通常长这样：

```java
@TableName("t_order")
public class OrderEntity {

    @TableId(type = IdType.ASSIGN_ID) // 显式声明雪花 ID 或 AUTO，全项目保持统一
    private Long id;

    private Long userId;
    private BigDecimal amount;
    private Integer status;

    @TableField(fill = FieldFill.INSERT)
    private LocalDateTime createTime;

    @TableField(fill = FieldFill.INSERT_UPDATE)
    private LocalDateTime updateTime;

    @TableLogic
    private Integer deleted;

    @Version
    private Integer version;
}
```

这里有三个高频特性的底层机制与避坑点必须吃透：

1. **自动填充（`MetaObjectHandler`）**：通过实现 `MetaObjectHandler` 的 `insertFill()` 和 `updateFill()`，调用 `strictInsertFill` / `strictUpdateFill` 自动写入 `createTime`、`updateTime`。如果还要填充 `createBy`、`updateBy`，务必从当前登录上下文取，绝不信任前端传入。注意只有走 MP 的 Entity 插入/更新方法时才会触发填充，纯手写 XML 不会自动填充。
2. **逻辑删除（`@TableLogic`）**：开启后，MP 会自动把 `deleteById` 改写成 `UPDATE ... SET deleted = 1 WHERE id = ? AND deleted = 0`，并在所有内置查询末尾自动拼上 `AND deleted = 0`。但要警惕两个大坑：**第一，逻辑删除不等于归档，表体积仍会无限膨胀；第二，唯一索引会与逻辑删除冲突**——如果 `username` 建了唯一索引，逻辑删除后用户再以同名注册就会报唯一键冲突！通常需要将唯一索引设计为 `(username, deleted)`，或引入 `deleted_at`（未删除为 0、删除填时间戳）参与联合唯一索引。此外，后台管理若要查询已删除数据，需手写自定义 XML SQL 绕开自动条件。
3. **乐观锁（`@Version`）**：配合 `OptimisticLockerInnerInterceptor` 插件，执行 `updateById(order)` 时 MP 会自动生成 `WHERE id = ? AND version = oldVersion` 并将 `version` 加 1。调用方必须检查返回行数 `rows == 1`，否则抛出并发冲突提示。它适合订单状态流转、配置编辑这类中低冲突场景，但不适合高并发热点计数器。

## 插件编排、分页与防手滑红线

`MybatisPlusInterceptor` 是 MP 3.4+ 的统一拦截器容器，添加内部拦截器时**强烈建议把分页插件放在最后**，且单库项目显式传入 `DbType` 避免每次动态解析数据库类型：

```java
@Configuration
public class MybatisPlusConfig {

    @Bean
    public MybatisPlusInterceptor mybatisPlusInterceptor() {
        MybatisPlusInterceptor interceptor = new MybatisPlusInterceptor();
        interceptor.addInnerInterceptor(new OptimisticLockerInnerInterceptor()); // 乐观锁
        interceptor.addInnerInterceptor(new BlockAttackInnerInterceptor());      // 拦截全表 update/delete
        interceptor.addInnerInterceptor(new PaginationInnerInterceptor(DbType.MYSQL)); // 分页放最后
        return interceptor;
    }
}
```

`BlockAttackInnerInterceptor` 是生产环境必备的安全气囊——一旦有人手滑写出没带任何 `WHERE` 条件的 `lambdaUpdate().set(...)` 或全表 `delete`，插件会直接解析 SQL 语法树并抛出异常拦截，防止删库跑路。

分页查询调用 `orderMapper.selectPage(Page.of(pageNo, pageSize), wrapper)` 后，务必把结果转换为自定义的 `PageResult<OrderVO>` 返回，不要直接把 MP 的 `Page<OrderEntity>` 吐给前端。同时限制 `pageSize` 最大值；遇到复杂 `LEFT JOIN` 自定义 XML 分页时，给所有表和列写清别名，若自动生成的 `COUNT(*)` 优化不准，直接关闭自动 count 或手写配套的 count SQL。

## Lambda Wrapper 与自定义 XML 的清晰分工

写单表动态查询和条件更新时，**一律优先使用 `LambdaQueryWrapper` / `LambdaUpdateWrapper`**，利用方法引用（`OrderEntity::getUserId`）在编译期锁定列名，杜绝手写字符串拼错字段名：

```java
int rows = orderMapper.update(
    null,
    Wrappers.lambdaUpdate(OrderEntity.class)
        .eq(OrderEntity::getId, orderId)
        .eq(OrderEntity::getStatus, OrderStatus.CREATED.getCode())
        .set(OrderEntity::getStatus, OrderStatus.CANCELED.getCode())
);
if (rows != 1) {
    throw new BizException("订单状态已变化");
}
```

使用 Wrapper 时有三个细节要留意：第一，调用 `selectOne` 或 `IService.getOne` 时如果数据库查出多条记录默认会抛 `TooManyResultsException`，能唯一的业务键务必建数据库唯一索引，不唯一的查询应显式分页或 `.last("limit 1")`；第二，如果一个查询 Wrapper 超过十几行并夹杂大量业务分支，就应当抽成私有构造 method 甚至直接回到 XML；第三，多表关联、分组统计、复杂 `resultMap`、动态排序白名单和需要深度 SQL 调优的查询，**果断回归 [MyBatis XML 动态 SQL](/notes/java-backend/mybatis-xml-dynamic-sql)**，不要为了炫技在 Java 代码里硬拼一坨可读性极差的 Wrapper。

最后在 Service 层，可以继承 `IService` / `ServiceImpl` 享受 `save`、`saveBatch(orders, 500)`（注意大批量导入需分批且走异步链路，不要用单个 HTTP 请求硬扛）等便捷方法，但对外暴露的接口方法必须具备清晰的业务语义（如 `createOrder(CreateOrderCommand)`、`cancelOrder(orderId, userId)`），并在 Service 层把控事务边界，绝不能让 Controller 绕过业务校验直接调 `mapper.insert()` 或 `service.save(entity)`。

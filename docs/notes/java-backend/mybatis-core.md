---
title: MyBatis 核心地基
sidebarTitle: MyBatis 核心地基
---

# MyBatis 核心地基

很多项目一上来就引入 [MyBatis-Plus](/notes/java-backend/mybatis-plus)，用惯了 `selectById` 和 `LambdaQueryWrapper`，一旦遇到多表关联、复杂统计、条件更新或线上 SQL 报错就开始发懵。MyBatis-Plus 只是在 MyBatis 之上的无侵入增强工具，真正负责解析 SQL、绑定参数、执行 JDBC 和映射结果集的地基始终是 **MyBatis** 本身。

## Mapper 接口与 XML 的绑定原理

在 MyBatis 中，我们只需要写一个 `@Mapper` 接口和对应的 XML 文件，并不需要手写任何实现类。运行期，MyBatis 会通过 JDK 动态代理为每个 Mapper 接口生成一个 **`MapperProxy`** 实例。当你调用 `productMapper.selectById(1001L)` 时，代理会把“接口全限定名 + 方法名”拼成一个唯一 Key，去核心配置对象 `Configuration` 里的 `mappedStatements` 表中查找对应的 `MappedStatement`，然后委托 `SqlSession` → `Executor` → `StatementHandler` / `ParameterHandler` / `ResultSetHandler` 完成整个 JDBC 执行与结果装配。

```java
@Mapper
public interface ProductMapper {
    ProductDO selectById(@Param("productId") Long productId);
}
```

```xml
<mapper namespace="org.example.flashmart.product.mapper.ProductMapper">
    <select id="selectById" resultType="org.example.flashmart.product.entity.ProductDO">
        select id, name, price, status, created_at, updated_at
        from product
        where id = #{productId}
    </select>
</mapper>
```

因此 XML 与接口之间存在两条铁的映射关系：**`namespace` 必须等于 Mapper 接口全限定名，`id` 必须等于 Mapper 方法名**。一旦启动或调用时抛出最经典的 `Invalid bound statement (not found)`，直接按四步排查：XML 是否落在 `mapper-locations` 扫描路径下、`namespace` 是否拼错、`id` 是否与方法名一致、Maven 打包时 `src/main/java` 下的 XML（如果没放 `resources`）是否被漏打进了最终 jar 包。

## 参数绑定、`#{}` 与 `${}` 安全红线

虽然单参数方法省略 `@Param` 时 XML 里可以用 `#{value}` 取到值，但工程里**强烈建议无论单参数还是多参数，一律显式标注 `@Param("xxx")`**。底层 `ParamNameResolver` 会把带注解的参数放进 `ParamMap`，既彻底告别难以阅读的 `param1`、`param2`，也能在多人重构参数顺序时避免静默错位。

关于 `#{}` 和 `${}` 的区别，务必从 JDBC 底层牢记：**`#{}` 是 `PreparedStatement` 的预编译占位符 `?`**，参数以纯数据形式通过 `setXxx()` 绑定，天然防 SQL 注入且能复用执行计划；**`${}` 是原样字符串拼接**，直接把内容拼进 SQL 语法树，存在极高 SQL 注入风险（更深入的预编译剖析见 [MyBatis XML 动态 SQL](/notes/java-backend/mybatis-xml-dynamic-sql)）。

工程铁律是：99% 的业务值一律使用 `#{}`；只有在 JDBC 不支持占位符的结构性位置（例如动态排序列名 `ORDER BY ${sortColumn} ${sortDirection}` 或分表表名）不得不用 `${}` 时，**必须在 Java 服务端通过不可变白名单 Map 严格转换后再传入 XML**：

```java
private static final Map<String, String> SORT_FIELD_MAP = Map.of(
    "createdAt", "created_at",
    "price", "price"
);

public String resolveSortField(String sortField) {
    String column = SORT_FIELD_MAP.get(sortField);
    if (column == null) {
        throw new BizException(ErrorCode.PARAM_INVALID);
    }
    return column;
}
```

同时排序方向 `sortDirection` 也必须严格限制为 `asc` 或 `desc`，绝不透传前端原始字符串。

## 结果映射：自动驼峰、`resultType` 与 `resultMap`

单表查询且字段能直接对应时，使用 `resultType` 并在配置中开启下划线转驼峰（`mybatis.configuration.map-underscore-to-camel-case: true`），MyBatis 就会自动把 `created_at` 映射到 Java 属性 `createdAt`。

遇到多表 `LEFT JOIN`、列别名复杂或存在一对多嵌套集合时，应当使用 `resultMap` 显式声明列与属性的映射关系，并且把联表查询结果承接到专门的查询 DTO/DO，不要把不属于主表的冗余字段硬塞进数据库 Entity：

```xml
<resultMap id="ProductDetailMap" type="org.example.flashmart.product.dto.ProductDetailDO">
    <id property="id" column="id"/>
    <result property="name" column="name"/>
    <result property="price" column="price"/>
    <result property="categoryName" column="category_name"/>
</resultMap>

<select id="selectDetailById" resultMap="ProductDetailMap">
    select p.id, p.name, p.price, c.name as category_name
    from product p
    left join category c on c.id = p.category_id
    where p.id = #{productId}
</select>
```

## 主键回填、条件更新行数与批量写入

### 插入后自动回填自增主键

使用数据库自增主键时，在 `<insert>` 上开启 `useGeneratedKeys="true"` 并指定 `keyProperty="id"`（注意这里填的是 **Java 对象的属性名**，不是数据库列名），执行 `productMapper.insert(product)` 后，MyBatis 会自动调用 JDBC `Statement.getGeneratedKeys()` 把生成的主键写回 `product.getId()`。

### 永远不要忽略 `update` 的受影响行数

在订单状态流转、库存扣减这类并发写场景里，`update` 方法的 `int` 返回值（受影响行数）本身就是最可靠的并发乐观锁判定依据：

```xml
<update id="updateStatus">
    update order_info
    set status = #{toStatus}, updated_at = now()
    where id = #{orderId} and status = #{fromStatus}
</update>
```

Service 层调用 `int affected = orderMapper.updateStatus(orderId, "WAIT_PAY", "PAID");` 后，必须校验 `if (affected != 1)` 立刻抛出业务异常，防止并发重复支付或状态回退。

### 批量插入的两个边界

使用 `<foreach collection="items" item="item" separator=",">` 拼多值 `INSERT` 时，Service 层**必须先拦截空集合**（否则会拼出非法 SQL 报错）；同时单批数量要切块控制（通常 300～1000 条一批），避免单条 SQL 超过 MySQL `max_allowed_packet` 上限或引发长时间表锁/主从延迟。

## 与 Spring 事务的协作及排障速查

在 Spring Boot 项目中，我们永远不需要也不应该自己手动调用 `sqlSession.commit()` 或 `sqlSession.rollback()`。`mybatis-spring` 会把线程安全的 `SqlSessionTemplate` 注入到每个 Mapper 代理中，底层通过 `SpringManagedTransaction` 自动从 `TransactionSynchronizationManager` 获取当前 Spring 事务绑定的同一条数据库连接。只要在 Service 层正确标注 `@Transactional(rollbackFor = Exception.class)`，同一事务内的所有 Mapper 调用就会天然处于同一个物理事务下同生共死。

日常开发遇到 MyBatis 异常，可按以下高频对照快速定位：

| 异常或现象 | 高频排查方向 |
| --- | --- |
| `Invalid bound statement not found` | 检查 XML `namespace`、方法 `id`、`mapper-locations` 路径及打包产物 |
| 绑定参数报错或取不到值 | 检查是否漏写 `@Param`，以及 XML 中的属性名拼写 |
| 查询返回的字段全部或部分为 `null` | 检查列别名、`map-underscore-to-camel-case` 配置与 `resultMap` 映射 |
| 批量插入报错 | 检查传入集合是否为空、单批 SQL 长度及字段类型匹配 |
| 更新没生效却不报错 | 检查 Service 是否忽略了受影响行数返回值，或 `WHERE` 条件未命中 |

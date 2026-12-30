---
title: MyBatis XML 动态 SQL
sidebarTitle: MyBatis 动态 SQL
---

# MyBatis XML 动态 SQL

当查询条件随前端筛选动态变化、或者需要多表关联与复杂排序时，在 Java 里用 `StringBuilder` 拼 SQL 既丑陋又危险。MyBatis 的 XML 动态 SQL 底层通过 **OGNL 表达式**评估条件，在解析阶段构建一棵 `SqlNode` 语法树（`IfSqlNode`、`WhereSqlNode`、`ForEachSqlNode` 等），每次执行时由 `DynamicSqlSource` 动态拼装出最终的 `BoundSql`。掌握这套标签语法以及 `#{}` 与 `${}` 的底层本质，就能写出既安全又高性能的复杂查询。

## 核心动态标签与防坑写法

### `<if>` 与 `<where>`：动态多条件查询

`<where>` 标签本质上是一个特化的 `<trim>`，它只会在内部至少有一个条件成立时才自动输出 `WHERE` 关键字，并智能剔除开头多余的 `AND` 或 `OR`：

```xml
<select id="selectPageByQuery" resultType="org.example.flashmart.product.dto.ProductListItemDO">
    select id, name, price, status, created_at
    from product
    <where>
        deleted = 0
        <if test="query.keyword != null and query.keyword != ''">
            and name like concat('%', #{query.keyword}, '%')
        </if>
        <if test="query.status != null and query.status != ''">
            and status = #{query.status}
        </if>
        <if test="query.categoryId != null">
            and category_id = #{query.categoryId}
        </if>
    </where>
    order by created_at desc, id desc
</select>
```

需要注意的是，`<where>` 只是帮你修剪语法，**它不会阻止全表扫描**。如果所有 `<if>` 都不成立且没有固定过滤条件，最终生成的 SQL 就是无条件的 `select ... from product`。因此后台列表查询务必强制分页并限制最大 `pageSize`。

### `<set>`：选择性字段更新

`<set>` 会自动补上 `SET` 关键字并剔除最后一个字段末尾多余的逗号。写动态更新时，末尾通常顺手带上 `updated_at = now()` 兜底（防止所有 `<if>` 均为空时语法报错），并强制要求带有明确的 `WHERE id = #{id}`（关键状态机变更还必须加上 `AND status = #{fromStatus}`）：

```xml
<update id="updateSelective">
    update product
    <set>
        <if test="name != null">name = #{name},</if>
        <if test="price != null">price = #{price},</if>
        <if test="status != null">status = #{status},</if>
        updated_at = now()
    </set>
    where id = #{id}
</update>
```

### `<foreach>`：`IN` 查询与批量插入

`<foreach collection="ids" item="id" open="(" separator="," close=")">` 是拼装 `IN (...)` 和多行 `VALUES (...), (...)` 批量插入的主力标签。这里有一条**铁律**：Service 层在调用 Mapper 前**必须先拦截空集合**（`if (CollectionUtils.isEmpty(ids)) return List.of();`），绝不能让空集合进入 XML 拼出 `where id in ()` 直接导致 SQL 语法报错。大批量插入时还要按 500～1000 条分批提交，避免撑爆单条数据包大小。

### `<choose>`、`<trim>` 与 `<sql>` 片段复用

- **`<choose>` / `<when>` / `<otherwise>`**：等价于 Java 的 `if / else if / else`。典型场景是后台订单检索：前端传了精确 `orderNo` 就只按订单号走唯一索引；没传订单号但传了 `userId` 就按用户索引查；都没传才按时间范围查（XML 里记得把 `>=` 和 `<` 转义为 `&gt;=` 和 `&lt;`），避免多个低选择性条件堆在一起导致优化器选错索引。
- **`<trim>`**：`<where>` 和 `<set>` 的底层通用版，通过 `prefix`、`prefixOverrides`、`suffix`、`suffixOverrides` 自定义前后缀修剪。
- **`<sql id="BaseColumns">` 与 `<include refid="BaseColumns"/>`**：适合复用基础字段列表或固定租户过滤条件，但切忌过度拆分把一条完整查询切得支离破碎，牺牲可读性。

## `#{}` 与 `${}`：预编译机制与 SQL 注入防线

几乎所有 MyBatis 安全漏洞都源于混用了 `#{}` 和 `${}`，理解它们交给 JDBC 驱动的不同形态就能一劳永逸：

| 对比维度 | `#{}` | `${}` |
| --- | --- | --- |
| 底层实现 | 替换为 JDBC `PreparedStatement` 占位符 `?` | 文本阶段直接字符串拼接进 SQL |
| 参数角色 | 独立作为**数据**通过 `setXxx()` 绑定 | 成为 **SQL 语法结构**的一部分 |
| SQL 注入防护 | 天然免疫（参数里的引号、分号、`drop table` 均按字面值匹配） | **极高注入风险**（用户输入可直接篡改条件或执行多语句） |
| 数据库执行计划 | 结构固定，可复用预编译缓存 | 每次拼接文本不同，难以复用 |
| 适用场景 | 99% 的普通查询值与写入值 | 仅限 JDBC 不支持占位符的表名、列名、排序方向，且**必须经过服务端白名单校验** |

以动态排序为例，如果直接把前端传来的 `sortField` 丢进 `order by ${sortField} ${sortDirection}`，攻击者只要传 `id desc; drop table product` 就可能直接注入。正确做法是在 Service 层用白名单 `switch` 或不可变 `Map` 强校验映射：

```java
public ProductPageQuery normalize(ProductPageRequest request) {
    String sortColumn = switch (request.sortField()) {
        case "createdAt" -> "created_at";
        case "price" -> "price";
        default -> throw new BizException(ErrorCode.PARAM_INVALID);
    };
    String sortDirection = "asc".equalsIgnoreCase(request.sortDirection()) ? "asc" : "desc";
    return new ProductPageQuery(request.keyword(), request.status(), sortColumn, sortDirection);
}
```

只有经过服务端白名单转换后的列名和方向，才允许进入 XML 的 `order by ${query.sortColumn} ${query.sortDirection}`。

## 稳定分页排序与动态 SQL 排查

写分页查询时，一个极易忽略的细节是**排序稳定性**。如果只写 `order by created_at desc`，当多条记录的 `created_at` 时间戳完全相同时，MySQL 在不同页之间可能返回不稳定顺序，导致翻页时数据重复出现或漏掉。加上主键作为第二排序字段（`order by created_at desc, id desc`）即可彻底消除分页漂移。而面对 `limit 100000, 20` 这类深分页慢查询，则需要改用游标分页（记录上一页最后一条的 `(created_at, id)`）或延迟关联（先走覆盖索引查出 20 个主键 ID 再回表）。

当动态 SQL 行为不符合预期或性能变慢时，本地可以临时开启 MyBatis SQL 日志（`log-impl: org.apache.ibatis.logging.stdout.StdOutImpl` 或将对应 Mapper 包的日志级别调到 `DEBUG`），拿到最终拼装出的真实 SQL 和参数，直接贴进数据库执行 `EXPLAIN` 核对索引命中情况，同时检查动态 `<if>` 是否少拼条件、集合是否判空、`${}` 是否严格白名单化。更多与 MyBatis 基础映射和 [MyBatis-Plus](/notes/java-backend/mybatis-plus) 的配合细节，可结合 [MyBatis 核心地基](/notes/java-backend/mybatis-core) 一起对照。

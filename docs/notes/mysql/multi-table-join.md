---
title: MySQL 多表联查
sidebarTitle: 多表联查
---

# MySQL 多表联查

多表联查不是把业务沾边的五六张表一股脑 `JOIN` 到一起。写联表 SQL 前，必须先搞清五件事：**谁是驱动主表、关联基数是一对一还是一对多、被驱动表的关联列有没有索引、`LIMIT` 分页会不会被行数放大、以及到底该让 MySQL 联查还是拆成批量查询在应用层组装**。

## 底层先懂一件事：MySQL 是怎么跑 `JOIN` 的

理解了 MySQL 执行 `JOIN` 的底层算法，你就能一眼看出哪条联表 SQL 会把数据库跑死：

- **Index Nested-Loop Join（NLJ，索引嵌套循环连接）**：先从**驱动表**（通常是过滤条件最强、结果集最小的那张表）取出每一行，再拿着关联列的值去**被驱动表**的索引树里做点查定位。假设驱动表有 $N$ 行、被驱动表有 $M$ 行，总代价大约是 $N \times \log_2 M$，非常高效。
- **Block Nested-Loop Join / Hash Join（MySQL 8.0.18+ 默认用 Hash Join 替代 BNL）**：一旦**被驱动表的关联列没有索引**，MySQL 就无法走索引点查，只能把驱动表数据放进内存 `join_buffer` 建哈希表（或分块循环），然后**全表扫描被驱动表**逐行比对。如果小表驱动大表且内存够，Hash Join 尚可接受；如果两张都是百万级大表，就会落盘并瞬间拖垮数据库。

由此得出两条铁律：**第一，小结果集驱动大表；第二，被驱动表的 `ON` 关联字段必须建索引**。

## 先定主表，分清 `JOIN` 类型与 `ON` / `WHERE`

主表通常是**过滤条件最强、结果集最小、且决定分页口径**的表。比如查用户订单列表：

```sql
select o.id, o.order_no, o.status, o.create_time
from orders o
where o.user_id = #{userId}
order by o.create_time desc
limit #{offset}, #{limit};
```

主表必须是 `orders`，千万不要一上来就顺手把 `order_items`、`products`、`payments` 全联进来——明细表是一对多，一联上就会把订单行数成倍放大，导致分页彻底算错。

### 常见 `JOIN` 类型

| 类型 | 语义 | 工程用法 |
| --- | --- | --- |
| `inner join` | 两表都匹配上才返回 | 查一定存在支付单的已支付订单 |
| `left join` | 保留左表全部行，右表无匹配则补 `NULL` | 查订单及可能尚不存在的退款单/支付单（最常用） |
| `right join` | 保留右表全部行 | 极少使用，统一调换表顺序改写为 `left join` 便于阅读 |
| `cross join` | 笛卡尔积（左表行数 × 右表行数） | 线上业务几乎不用，误漏 `ON` 条件会酿成事故 |

### `LEFT JOIN` 最容易踩的坑：`ON` 和 `WHERE` 放错位置

`ON` 决定右表哪些行参与关联匹配，`WHERE` 决定关联完成后的最终结果保留哪些行。看下面两段 SQL 的天壤之别：

```sql
-- 陷阱：右表条件写在 WHERE 里，没有支付单的行 p.pay_status 为 NULL，会被直接过滤掉！
-- 实际效果悄悄退化成了 INNER JOIN
select o.id, p.pay_status
from orders o
left join payment_orders p on p.order_id = o.id
where p.pay_status = 1;

-- 正确：想保留全部订单，只关联成功的支付单，右表过滤条件必须写进 ON
select o.id, p.pay_status
from orders o
left join payment_orders p
  on p.order_id = o.id
 and p.pay_status = 1
where o.user_id = #{userId};
```

## 一对一联查 vs 一对多联查的边界

### 一对一：按索引精准联查，完全没问题

订单主表和支付单基本是一对一，且通过唯一订单号点查只返回 1 行：

```sql
select o.id,
       o.order_no,
       o.status,
       p.pay_no,
       p.pay_status
from orders o
left join payment_orders p on p.order_id = o.id
where o.order_no = #{orderNo};
```

只要 `orders` 有 `uk_orders_order_no(order_no)`、被驱动表 `payment_orders` 有 `idx_payment_orders_order(order_id)`，执行计划就能达到 `const` + `ref`，毫秒级返回。

### 一对多：详情页可联查，列表分页绝不能直接联

单笔订单详情页（`where o.order_no = #{orderNo}`）联查明细表 `order_items`（配 `idx_order_items_order(order_id)`）问题不大，因为一笔订单通常只有几条明细：

```sql
select o.id,
       o.order_no,
       o.status,
       i.product_id,
       i.product_name,
       i.buy_count
from orders o
join order_items i on i.order_id = o.id
where o.order_no = #{orderNo};
```

**但列表分页绝对不能这么写**：

```sql
-- 错误示范：一个订单若有 3 个明细会被展开成 3 行，LIMIT 10 实际只截到了 3~4 笔订单！
select o.id, o.order_no, i.product_name
from orders o
join order_items i on i.order_id = o.id
where o.user_id = #{userId}
order by o.create_time desc
limit 0, 10;
```

正确解法是**拆成两次查询 + 应用层组装**：第一步只查主表完成准确分页（`select id, order_no, status, create_time from orders where user_id = #{userId} order by create_time desc limit 0, 10`）；第二步拿着这 10 个订单 ID 批量查明细（`select * from order_items where order_id in (...) order by order_id, id`）；第三步在 Java 内存里用 `Collectors.groupingBy` 分组挂回订单。

## 联查索引检查、列别名与先分页再联查

1. **验证被驱动表索引**：写完联表 SQL 必须跑 `EXPLAIN`，确认两张表的 `type` 为 `eq_ref` / `ref` / `range`，没有对被驱动表出现 `ALL` 全表扫，也没有大范围 `Using temporary` / `Using filesort`。
2. **严禁联表 `SELECT *`**：多张表几乎都有同名列（`id`、`status`、`create_time`），`SELECT *` 不仅会带出无用大字段，还会导致 MyBatis 结果映射列名冲突错位。必须显式列出字段并起清晰别名：

```sql
select o.id as order_id,
       o.order_no,
       o.status as order_status,
       i.id as item_id,
       i.product_name
from orders o
join order_items i on i.order_id = o.id
where o.id = #{orderId};
```

3. **一对一列表可采用“先分页再联查”**：如果列表页必须顺带展示一对一的支付状态，可以先在子查询里对主表做 `LIMIT` 收敛行数，外层再关联支付单：

```sql
select o.id,
       o.order_no,
       p.pay_status
from (
    select id, order_no, create_time
    from orders
    where user_id = #{userId}
    order by create_time desc
    limit #{offset}, #{limit}
) o
left join payment_orders p on p.order_id = o.id
order by o.create_time desc;
```

4. **高频聚合统计优先冗余计数列**：比如列表页要显示每个订单有几件商品，如果每次都 `left join order_items ... group by o.id, o.order_no`，成本极高。由于订单明细数下单后基本不变，直接在主表冗余一个 `orders.item_count` 字段省掉全部联表聚合。

## 什么时候 `JOIN`，什么时候应用层组装

| 业务场景 | 推荐做法 |
| --- | --- |
| 一对一关联、结果集小 | 直接 `JOIN`（被驱动表有索引） |
| 一对多单条详情页 | 可 `JOIN`，也可拆成两条短查询 |
| 一对多列表分页 | **必须先分页查主表，再 `IN (...)` 批量查子表，应用层组装** |
| 同时关联多个一对多子表 | **严禁大 `JOIN`**（例如 3 个明细 × 2 张券 × 5 条物流 = 30 行，笛卡尔乘法爆炸） |
| 关联字段来自 Redis 缓存或远程微服务 | 应用层批量查询并组装 |
| 复杂组合筛选加排序 | 先用 `EXPLAIN` 实测，必要时拆分路径或上搜索引擎 |

Java 应用层组装的标准写法非常干净，先提取主表 ID 列表，再一次批量查询子表，最后用 **`Collectors.groupingBy(OrderItemDO::getOrderId)`** 构建 `Map<Long, List<OrderItemDO>>`（底层遍历一次构建 `HashMap`，时间复杂度 $O(N)$），彻底避免循环里逐条查库的 **N+1 查询问题**：

```java
List<OrderDO> orders = orderMapper.selectUserOrders(userId, page);
List<Long> orderIds = orders.stream().map(OrderDO::getId).toList();

List<OrderItemDO> items = orderItemMapper.selectByOrderIds(orderIds);
Map<Long, List<OrderItemDO>> itemMap = items.stream()
        .collect(Collectors.groupingBy(OrderItemDO::getOrderId));
```

（工程小细节：如果 `orders` 为空，务必先判空直接返回空列表，避免生成非法 SQL `where order_id in ()` 报错。）索引命中与回表分析可结合 [MySQL 索引与 EXPLAIN](/notes/mysql/indexes-explain)、[MySQL 索引原理与回表](/notes/mysql/index-principles-covering) 以及 [Java 常用集合](/notes/java-backend/java-collections) 一起排查。

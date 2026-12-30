---
title: MySQL 索引与 EXPLAIN
sidebarTitle: 索引与 EXPLAIN
---

# MySQL 索引与 EXPLAIN

建索引很容易，难的是搞清楚“这条 SQL 到底有没有用上索引、用到了联合索引的第几列、扫了多少行、有没有回表或落盘排序”。这篇笔记从工程代价出发，把联合索引的排列规律、最容易踩坑的失效写法，以及 `EXPLAIN` 逐列诊断方法一次讲透。

## 索引的工程代价：为什么不能见字段就建

索引本质是用额外空间和写入开销换读取速度。每增加一棵二级索引 B+Tree，都会同步增加六项成本：磁盘空间占用、InnoDB Buffer Pool 内存挤占、`INSERT` 写入成本、`DELETE` 标记删除成本、`UPDATE` 更新索引列时触发页分裂的成本，以及优化器分析执行计划的选择成本。

工程上的取舍很直接：读多写少的查询表可以多配几条精准索引；写多读少的流水、日志表必须克制；高频核心接口值得定制联合索引甚至覆盖索引；低频后台管理查询，不一定值得为了它拖慢全表写入。

## 单列索引 vs 联合索引与最左前缀原则

单列索引（`create index idx_orders_user_id on orders(user_id);`）在真实业务里往往不够用，因为线上查询几乎都是多条件组合加排序：

```sql
select id, order_no, status, create_time
from orders
where user_id = #{userId}
  and status = 'PENDING_PAYMENT'
order by create_time desc
limit 20;
```

对这条 SQL 来说，建一条联合索引 `create index idx_orders_user_status_time on orders(user_id, status, create_time);` 的收益远大于分别建 `idx_user_id`、`idx_status`、`idx_create_time` 三条单列索引——后者在多数情况下优化器只会挑其中一条来用（极少数情况才会走成本较高的 Index Merge 索引合并），另外两条完全浪费；而联合索引可以把过滤和排序在一棵 B+Tree 里一次完成。

### 最左前缀原则的底层原因

联合索引 `(user_id, status, create_time)` 在 B+Tree 叶子节点里是**严格按从左到右的字典序**排列的：先按 `user_id` 排序，同一个 `user_id` 内部再按 `status` 排序，两者都相同时再按 `create_time` 排序。就像一本按“姓 -> 名 -> 出生年份”编排的电话簿：

- `where user_id = ?`：命中第一列，直接定位区间。
- `where user_id = ? and status = ?`：命中前两列，进一步缩小区间。
- `where user_id = ? and status = ? order by create_time desc`：前两列等值锁定后，区间内的 `create_time` 天然有序，逆序扫前 20 条即可停下，省去排序。
- `where status = ?`：跳过最左列 `user_id`，在整棵树里 `status` 并不是全局有序的，无法利用 B+Tree 二分定位。

### 联合索引列顺序的通用排法

通常遵循 **`等值过滤列 -> 范围条件列 / 排序列 -> 覆盖展示列`**，但最终必须贴合真实 SQL：

1. **用户订单列表**：`where user_id = #{userId} order by create_time desc limit 20`，建 `idx_orders_user_time(user_id, create_time)`。`user_id` 做等值定位，`create_time` 承接倒序分页。
2. **后台状态筛选**：`where status = #{status} and create_time >= #{startTime} and create_time < #{endTime} order by create_time desc limit 20`，建 `idx_orders_status_time(status, create_time)`。`status` 等值收敛，`create_time` 兼顾范围与排序。
3. **超时订单扫描**：`where status = 'PENDING_PAYMENT' and close_deadline_time <= now() order by close_deadline_time limit 100`，建 `idx_orders_status_close_deadline(status, close_deadline_time)`，精准服务超时关单任务。

### 范围条件之后的列为什么容易“截断”

假设建了 `idx_status_time_user(status, create_time, user_id)`，但 SQL 写的是：

```sql
where status = 'PAID'
  and create_time >= '2026-06-01 00:00:00'
  and user_id = 10001
```

在 `status = 'PAID'` 且 `create_time >= '2026-06-01'` 的连续叶子区间里，`user_id` 是乱序分布的，所以 `user_id` 无法继续缩小 B+Tree 扫描范围（只能依靠索引下推 ICP 在扫描时顺带过滤，减少无效回表）。如果高频按用户查，应该把等值列全部放到范围列前面：`idx_user_status_time(user_id, status, create_time)`。

### 覆盖索引与低选择性字段

- **覆盖索引**：当查询 `select id, order_no, status, create_time from orders where user_id = #{userId} order by create_time desc limit 20` 所需列全在索引里时，建 `idx_user_time_cover(user_id, create_time, id, order_no, status)` 可以直接免去回表。但绝不要把整张表的字段全塞进索引，只给高频、稳定、返回列少的查询做覆盖。
- **低选择性字段**：像 `deleted`（0/1）、`gender`（男/女）或枚举值极少的 `status`，单独建 `idx_orders_deleted` 几乎筛不掉多少行，优化器算下来回表不如全表扫，会直接放弃它。通常视查询场景放进联合索引（如 `idx_orders_user_deleted_time(user_id, deleted, create_time)`），也不要机械地把 `deleted` 塞进每张表的第二列。

## 常见索引失效场景拆解

### 1. 函数包裹或对索引列做算术运算

```sql
-- 失效：函数或表达式破坏了 B+Tree 原始有序性
where date(create_time) = '2026-06-01'
where amount + 10 > 100

-- 有效：把计算移到右侧常量上，保持索引列裸露
where create_time >= '2026-06-01 00:00:00'
  and create_time < '2026-06-02 00:00:00'
where amount > 90
```

### 2. `LIKE` 模糊查询的六种陷阱

普通 B+Tree 索引按字符串从左到右逐字符排序，因此它只擅长精确等值和前缀匹配（`where username = 'alice'`、`where username like 'alice%'`，后者本质等价于 `where username >= 'alice' and username < 'alicf'`）。以下六种情况会让普通索引失效或退化：

- **左模糊**：`where username like '%alice'`，最左侧字符未知，B+Tree 找不到起始定位点。
- **前后模糊**：`where username like '%alice%'`，或者 Java/MyBatis 里常见的 `where product_name like concat('%', #{keyword}, '%')`，全表或全索引扫描，小表可忍、大表必慢。
- **函数包裹后再 `LIKE`**：`where lower(username) like 'alice%'`。需要忽略大小写时，要么写入时同步存规范化列 `username_lower`，要么在建表时选用大小写不敏感的字符序（如 `utf8mb4_0900_ai_ci`）。
- **联合索引跳过前导列**：索引为 `(user_id, status, username)`，只写 `where username like 'alice%'` 无法定位；必须带上左侧等值条件 `where user_id = #{userId} and status = 1 and username like 'alice%'`。
- **前缀选择性太差**：即使是 `where product_name like '手机%'`，如果库里一半商品都以“手机”开头，优化器评估走索引回表代价高于全表扫，依然会放弃索引。

业务确实需要任意包含搜索时，小数据量可限定范围接受，中大数据量应考虑 MySQL 全文索引、专门搜索表或 Elasticsearch，不要为了模糊搜索给普通列乱建 B+Tree 索引。

### 3. 隐式类型转换与破坏最左前缀

字段是 `user_id bigint` 却传字符串 `where user_id = '10001'`，或者更危险的反例——索引列是 `varchar` 却传整数 `where order_no = 10001`。MySQL 在比较字符串和数字时会自动把字符串转为浮点数，等价于对 `varchar` 索引列套了函数，直接导致全表扫描。Java 层的参数类型必须和数据库字段类型严格对齐。同样，联合索引 `(user_id, status, create_time)` 如果只查 `where status = 'PAID'`，要么改 SQL 补前导条件，要么按真实高频需求另建索引。

## `EXPLAIN` 与 `EXPLAIN ANALYZE` 逐列诊断

验证索引有没有生效，跑一次 `EXPLAIN` 就能看到优化器最终敲定的执行计划：

```sql
explain
select id, order_no, status, create_time
from orders
where user_id = 10001
order by create_time desc
limit 20;
```

MySQL 8.0.18+ 还提供了 **`EXPLAIN ANALYZE`**，它会**真正执行这条 SQL** 并打印出每个算子的实际耗时、实际扫描行数和循环次数，比预估值准确得多——但正因为它会真实执行，生产环境对大查询和写语句必须极其谨慎。

### 七个必看字段

| 字段 | 底层含义与排查重点 |
| --- | --- |
| `type` | 访问方式，直接反映查询复杂度（从最优到最差：`system/const` -> `eq_ref` -> `ref` -> `range` -> `index` -> `ALL`） |
| `possible_keys` | 优化器认为理论上可能用到的候选索引 |
| `key` | 经过基于统计信息的成本模型计算后，实际选中的索引 |
| `key_len` | **实际用到的索引字节长度**。排查联合索引到底命中了几列全靠它（如 `bigint not null` 占 8 字节，可空加 1 字节；`utf8mb4` 下 `varchar(N)` 占 $4N + 2$ 字节） |
| `rows` | 优化器预估需要扫描的行数，即使 `key` 不为空，`rows` 高达几十万依然会慢 |
| `filtered` | 存储引擎返回的行中，在 Server 层再过滤后预计剩余的百分比 |
| `Extra` | 附加执行细节，决定是否回表、是否排序、是否建临时表 |

### `type` 级别怎么判断

| `type` 值 | 含义 | 工程判断 |
| --- | --- | --- |
| `const` | 主键或唯一索引等值匹配，最多命中 1 行 | 最理想 |
| `eq_ref` | 多表联查时，被驱动表通过主键或唯一非空索引关联 | 非常理想 |
| `ref` | 非唯一索引（或联合索引左前缀）等值匹配 | 常见且健康 |
| `range` | 索引范围扫描（`>`、`<`、`between`、`in`、`like 'abc%'`） | 常见，需结合 `rows` 看区间大小 |
| `index` | 扫描整棵索引树（常见于覆盖索引全扫） | 大表有风险，需关注行数 |
| `ALL` | 全表扫描聚簇索引 | 几十行的小表正常，大表高频接口必须处理 |

### `Extra` 常见信号拆解

- **`Using index`**：触发覆盖索引，查询列全部在二级索引里拿到，无需回表，是极好的信号。
- **`Using index condition`**：触发**索引条件下推（ICP）**，InnoDB 在扫描二级索引时就提前用索引里的其他条件过滤掉不满足的记录，减少无谓的回表次数。
- **`Using where`**：存储引擎把行返回给 Server 层后，Server 层再做 `WHERE` 过滤。本身不算坏事，要结合 `rows` 看是否扫了太多无用行。
- **`Using filesort`**：无法直接利用索引顺序输出，需要额外排序（小结果集在内存 `sort_buffer` 里完成，并非一定写磁盘文件）。看到它不用慌，看清排序行数和 `LIMIT` 大小再决定是否调整索引。
- **`Using temporary`**：需要创建内部临时表（常见于复杂 `GROUP BY`、`DISTINCT`、跨表排序），大数据量时容易落盘拖垮性能，需重点优化。

## 三个典型生产案例

### 案例一：用户订单列表

```sql
select id, order_no, status, payable_amount, create_time
from orders
where user_id = 10001
order by create_time desc
limit 20;
```

配上 `idx_orders_user_time(user_id, create_time)` 后，理想执行计划是 `key = idx_orders_user_time`，`type = ref`（或 `range`），`rows` 接近该用户实际订单数，且无大范围 `Using filesort`。如果 `key = null`，按四项逐一排查：索引是否存在、参数类型是否一致、索引列是否被函数包裹、测试表数据量是否太小（几十行时优化器认为全表扫更快）。

### 案例二：后台按状态和时间范围查

```sql
select id, order_no, user_id, status, create_time
from orders
where status = 'PAID'
  and create_time >= '2026-06-01 00:00:00'
  and create_time < '2026-06-02 00:00:00'
order by create_time desc
limit 50;
```

即使命中了 `idx_orders_status_time(status, create_time)`，如果一天内 `PAID` 订单本身就有几百万行（跑一下同条件的 `select count(*)` 就能确认），单靠加索引也无法让深翻页瞬间变快。此时应从业务和架构层入手：增加更细筛选条件、按时间分区或冷热归档、后台导出改异步任务、统计口径做预聚合。

### 案例三：深分页的两种改法

`limit 100000, 20` 必须扫过并丢弃前 10 万行。首选改**游标分页**：

```sql
-- 按主键游标
select id, order_no, create_time
from orders
where user_id = 10001
  and id > #{lastId}
order by id
limit 20;

-- 按时间倒序游标（配合 idx_orders_user_time）
select id, order_no, create_time
from orders
where user_id = 10001
  and create_time < #{lastCreateTime}
order by create_time desc
limit 20;
```

如果后台确实必须支持任意跳页，可采用**先查 ID 再回表**（两步查或延迟关联）：第一步 `select id from orders where status = 'PAID' order by create_time desc limit 100000, 20` 纯走二级覆盖索引拿到 20 个主键，第二步 `select id, order_no, user_id, status, payable_amount, create_time from orders where id in (...)` 只回表 20 行。但深分页本质仍要跳过大量索引项，产品上同步限制最大翻页深度才治本。

## 索引设计、清理与常见误区

设计新索引时按七步闭环推进：

<NoteFlow :steps="[
  { title: '1. 写出核心 SQL', desc: '先落真实查询语句，标出等值条件、范围条件、排序列和返回列。' },
  { title: '2. 设计联合索引', desc: '例如 where user_id=? and status=? and create_time<? order by create_time desc -> 建 (user_id, status, create_time)。' },
  { title: '3. EXPLAIN 验证', desc: '核对 key、key_len、type、rows 与 Extra，确认符合预期。' },
  { title: '4. 真实数据量压测', desc: '测试库 1000 行和生产库 1000 万行执行计划可能截然不同，必须用接近真实分布的数据测耗时。' },
  { title: '5. 权衡覆盖与写代价', desc: '高频列表可评估扩展覆盖索引 (user_id, status, create_time, id, order_no)，确认写入成本可接受。' }
]" />

索引也不是建了就一辈子不动。定期通过 `show index from orders;` 配合 `sys.schema_unused_indexes` 与慢日志清理长期无用的冗余索引。但删索引前必须确认五件事：有没有线上 SQL 用到、有没有低频定时任务用到、有没有承载**唯一约束**语义（唯一索引绝不能随便删）、是否关联外键、是否是关键排障 SQL 依赖的索引。

最后顺手避开五个高频误区：不要给每个 `WHERE` 列各建一个单列索引；不要只看 `key` 不看 `rows`；不要看到小结果集 `Using filesort` 就强行加索引；不要为了覆盖把所有列塞进索引；不要用测试库几百行数据的 `EXPLAIN` 代表生产千万行数据的表现。

---
title: MySQL 慢 SQL 排查
sidebarTitle: 慢 SQL 排查
---

# MySQL 慢 SQL 排查

线上接口突然飙到 3 秒，最忌讳拍脑袋“先加个索引试试”。很多时候接口慢根本不是缺索引，而是参数数据倾斜、深分页回表、大字段拖垮网络、长事务锁等待，甚至只是 HikariCP 连接池耗尽。排查慢 SQL 要讲究证据链：**拿原 SQL 与真实参数 -> 摸清数据量 -> 看执行计划与锁状态 -> 针对根因下刀 -> 真实数据复测**。

## 第一步：拿到完整的慢 SQL 现场

定位慢 SQL 的六个常见入口：应用慢接口日志、MyBatis SQL 日志、MySQL 慢查询日志、APM 链路追踪（如 SkyWalking / ARMS）、`show full processlist` 实时快照、以及云数据库监控平台。

应用日志里至少要同时打印六个要素：**SQL 模板、真实绑定参数、执行耗时、接口名、`traceId`、以及 `userId` / `orderId` 等核心业务 ID**。如果日志里只有一句 `selectOrderList cost 3000ms` 却没有 SQL 和参数，复现会非常痛苦。

### 开启与查看慢查询日志

```sql
-- 查看当前慢查询日志状态与阈值
show variables like 'slow_query_log';
show variables like 'long_query_time';
show variables like 'slow_query_log_file';

-- 临时开启（超过 1 秒记录，注意新连接生效）
set global slow_query_log = on;
set global long_query_time = 1;
```

生产环境不要长期把 `long_query_time` 设得过低（比如 `0.05` 秒），否则高频日志写入反而会拖慢磁盘 I/O；合理阈值（如 0.5~1 秒）能帮你抓出真正的头号慢 SQL，而不是靠猜。

### 实时抓正在跑的慢语句与锁等待

```sql
show full processlist;
```

重点扫视返回结果里的八列：

| 字段 | 排查关注点 |
| --- | --- |
| `Id` | 线程/连接 ID（紧急止血时可用于 `KILL QUERY <id>`） |
| `User` / `Host` | 是哪个业务账号、哪台应用机器打过来的流量 |
| `db` | 当前操作的数据库 |
| `Command` | `Query` 表示正在执行，大量 `Sleep` 往往意味着连接池配置偏大或长事务未提交 |
| `Time` | 当前状态已经持续了多少秒 |
| `State` | 关键信号：`Sending data`（常在大量扫表/回表）、`Creating sort index`（排序）、`Locked` / `Waiting for table metadata lock`（锁等待） |
| `Info` | 正在执行的完整 SQL 原文 |

如果大片连接的 `State` 停在 `Locked` 或 `Waiting for ...`，说明**不是 SQL 本身执行慢，而是被别的事务或 DDL 锁住了**，此时加索引毫无用处。

## 第二步：带真实参数摸清数据量，再跑 `EXPLAIN`

同一条 SQL 在不同参数下表现可能天差地别：比如 `where user_id = ? order by create_time desc limit 20`，普通用户 A 只有 5 笔订单，大客户或测试账号 B 有 50 万笔订单，执行成本完全不在一个量级。所以**绝不能拿本地造的几十行测试数据代替线上真实参数排查**。

拿到真实参数（如 `user_id = 10001`、`status = 'PAID'`、时间区间）后，先摸清表总行数和过滤后行数：

```sql
select count(*) from orders;

select count(*) from orders where user_id = 10001;

select count(*)
from orders
where status = 'PAID'
  and create_time >= '2026-06-01 00:00:00'
  and create_time < '2026-06-08 00:00:00';
```

如果条件过滤完本身还剩几十万行，那慢往往是因为业务查询范围太大，而不是索引没建好。接着用真实参数跑 `EXPLAIN`（测试/从库环境在 MySQL 8 下可用 `EXPLAIN ANALYZE` 看真实耗时和实际扫描行数，生产环境慎对大查询执行 `EXPLAIN ANALYZE`）：

```sql
explain
select id, order_no, status, create_time
from orders
where user_id = 10001
order by create_time desc
limit 20;
```

逐列核对 `type`、`possible_keys`、`key`、`rows`、`filtered`、`Extra`：是否命中预期索引、预估扫描行数是否过大、有没有 `Using filesort` / `Using temporary` 或 `ALL` 全表扫描。

## 六类最常见的慢查询根因与真实案例

### 1. 缺索引或联合索引列顺序不匹配

查 `where user_id = 10001 order by create_time desc limit 20`，如果表里只有 `idx_status_time(status, create_time)` 或干脆没索引，就会退化成全表扫描或大范围排序。配齐 `idx_orders_user_time(user_id, create_time)` 即可让等值过滤和倒序输出一气呵成；如果单用户订单实在太多，再叠加游标分页、轻量字段、限制默认时间范围和历史订单归档。

### 2. 后台多条件组合筛选（企图靠一个万能索引解决一切）

后台订单列表经常支持按订单号、用户 ID、收货人手机号、状态、时间区间任意组合筛选：

```sql
select id, order_no, user_id, status, payable_amount, create_time
from orders
where status = 'PAID'
  and create_time >= '2026-06-01 00:00:00'
  and create_time < '2026-06-08 00:00:00'
order by create_time desc
limit 50;
```

如果一周内 `PAID` 订单就有几百万行，不要指望一条万能索引覆盖全部筛选组合，更不要在 MyBatis XML 里用几十个 `<if>` 拼出一条不可控的巨型 SQL。正确做法是在业务入口**按查询路径分流**：按 `order_no` 精确查走 `uk_order_no`，按 `user_id` 查走 `idx_user_time`，按 `status + create_time` 查走 `idx_status_time`，大数据量导出走异步任务。

### 3. `SELECT *` 把大字段拖进列表页

假设商品表包含 `detail_html`（富文本详情）和 `attributes_json` 等大字段，列表页如果直接写 `select * from product where category_id = #{categoryId} limit 20`，不仅必定回表，还会触发 InnoDB 读取外部溢出页（Off-Page），大幅拖慢磁盘 I/O、网络传输和 MyBatis 对象反序列化。列表页只查轻量字段 `select id, name, price, main_image`，点进详情页再按主键 `id` 查完整大字段。

### 4. 深分页 `LIMIT 100000, 20`

跳过前 10 万行意味着大量无效扫描与回表。前台和滚动加载统一改成游标分页（`where id > #{lastId} order by id limit 20` 或按 `lastCreateTime` 倒序），后台跳页限制最大页数或改用延迟关联（先走覆盖索引拿 ID 再回表）。

### 5. 函数包裹索引列导致失效

`where date(create_time) = '2026-06-01'` 会让 `idx_orders_create_time(create_time)` 彻底失效，改成等价的左闭右开区间 `where create_time >= '2026-06-01 00:00:00' and create_time < '2026-06-02 00:00:00'`，把计算留在常量侧即可立刻恢复索引范围扫描。

### 6. 实时聚合统计扫大表

```sql
select status, count(*)
from orders
where create_time >= '2026-06-01 00:00:00'
  and create_time < '2026-07-01 00:00:00'
group by status;
```

订单量上千万时，每次打开后台看板都实时扫一个月全量数据必定卡死。这类统计需求应该跳出单条 SQL 优化思路：缩小默认时间范围、建按天预聚合统计表、定时任务离线计算，或放到只读从库/分析库异步生成报表。

## 分清慢 SQL、锁等待与连接池耗尽

线上接口超时不一定是 SQL 慢，三类现象必须一眼区分：

- **纯慢 SQL**：执行计划差，扫描行数多、回表多或排序落盘，`EXPLAIN` 就能照出原形。
- **锁等待**：SQL 本身几毫秒就能跑完，但被另一个长事务或未提交写事务挡住。通过 `show full processlist` 和 `show engine innodb status` 找持锁方，治理靠缩短事务、补齐更新索引、固定加锁顺序、大批量拆小事务。
- **连接池耗尽**：Spring Boot 日志里直接报 **`Connection is not available, request timed out`**（HikariCP 等待借连接超时）。重点看活跃连接数是否打满、是不是有慢 SQL 或长事务占着连接不还。**千万不要一看到这个报错就盲目把 `maximum-pool-size` 从 20 调成 200**——如果根因是慢 SQL，调大连接池只会让 200 个慢查询同时打爆数据库 CPU，雪崩更快。

## 十级优化优先级与 MyBatis 配合

遇到慢查询时，按成本从低到高、收益从大到小的顺序逐级排查，索引重要但绝不是唯一手段：

<NoteFlow :steps="[
  { title: '1~4. 减法与 SQL 改写', desc: '砍掉无用查询 -> 缩小业务查询范围 -> 去掉 SELECT * 只返回必要列 -> 深分页改游标或延迟关联。' },
  { title: '5~6. 索引与数据治理', desc: '设计匹配访问路径的联合/覆盖索引 -> 拆大字段表或对冷历史数据做分区/归档。' },
  { title: '7~10. 架构级分流', desc: '热点结果加 Redis 缓存 -> 报表/导出异步化 -> 建预聚合统计表 -> 复杂检索和分析下沉到 ES / OLAP 引擎。' }
]" />

在 MyBatis 代码层也要提前为可排查性铺路：每个 Mapper 方法写清注释说明依赖的索引与分页方式，并用 **`@Param`** 显式命名参数，避免几十个 `<if>` 塞进一个万能方法：

```java
public interface OrderMapper {

    /**
     * 查询用户订单列表。
     *
     * <p>使用 idx_orders_user_time 索引，按创建时间倒序分页。</p>
     */
    List<OrderListVO> selectUserOrderList(@Param("userId") Long userId,
                                          @Param("lastCreateTime") LocalDateTime lastCreateTime,
                                          @Param("limit") int limit);
}
```

这里 **`@Param`** 的作用是在编译后保留参数名映射给 MyBatis XML，确保多参数传参清晰可读；`LocalDateTime lastCreateTime` 作为游标参数直接落在索引列 `create_time < #{lastCreateTime}` 上，从接口契约层就杜绝了 `offset` 深分页隐患。

## 规范的慢 SQL 排查记录示范

每次线上治理完慢 SQL，留一份带证据和前后对比的记录，比一句“加了索引优化好了”有价值得多：

- **接口与耗时**：`GET /api/orders`，优化前 `3.2s`。
- **真实参数与量级**：`user_id = 10001`；`orders` 总计 `1200 万` 行，该用户下有 `48 万` 行。
- **`EXPLAIN` 证据**：`key = idx_orders_user_time`，`rows = 480000`，`Extra = Using where`。
- **根因**：单用户订单量极大且使用 `offset` 深分页，导致大量回表与行跳过。
- **处理方案**：改游标分页；列表裁剪为轻量字段；默认限制最大查询时间跨度。
- **复测验证**：相同真实参数下耗时从 `3.2s` 降至 `80ms`。

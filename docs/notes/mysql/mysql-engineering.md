---
title: MySQL 工程实践
sidebarTitle: 工程实践总览
---

# MySQL 工程实践

写业务系统时，MySQL 从来不是孤立的“写几句 SQL 查出来就行”。表结构决定了磁盘上数据怎么排列，索引决定了查询和加锁会扫多少页，事务边界决定了数据库连接会被占多久，而 Java 层的 MyBatis、连接池和缓存同步策略，直接决定了高并发下这套库扛不扛得住。这篇总览把这条工程链条完整串起来。

## 表设计：先写访问路径，再写 DDL

很多人建表的习惯是照着原型图把字段一个个堆进 `create table`，等上线后发现列表页全表扫描、定时任务扫超时订单卡死、支付回调和用户取消并发撞车。

正确的顺序是**先把这张表未来所有的读、写和并发冲突写清楚**：

<NoteTree :nodes="[
  {
    name: '订单表 t_order 访问路径清单',
    children: [
      {
        name: '主要写入入口',
        children: [
          { name: '用户下单创建订单', note: 'INSERT，需要防 order_no 重复' },
          { name: '支付成功更新状态', note: 'UPDATE status/pay_time，需要状态机条件兜底' },
          { name: '用户或超时取消订单', note: 'UPDATE status，与支付存在并发竞争' }
        ]
      },
      {
        name: '主要查询入口',
        children: [
          { name: '按 order_no 查详情', note: '高频点查 -> 对应 uk_order_no' },
          { name: '按 user_id 分页查列表（create_time 倒序）', note: '前台高频 -> 对应 idx_user_time' },
          { name: '后台按 status + create_time 分页查', note: '运营检索 -> 对应 idx_status_time' },
          { name: '定时任务扫描超时未支付订单', note: '按 status 与时间范围扫 -> 复用 idx_status_time' }
        ]
      },
      {
        name: '核心并发冲突点',
        children: [
          { name: '支付回调与取消订单同时到达', note: '绝对不能两个都成功' },
          { name: '重试或并发下单生成相同 order_no', note: '必须由数据库唯一索引兜底' }
        ]
      }
    ]
  }
]" />

访问路径定下来之后，建表语句里的每一个字段、约束和索引就都有了明确的出处：

```sql
create table t_order (
    id bigint not null primary key,
    order_no varchar(64) not null,
    user_id bigint not null,
    amount decimal(18, 2) not null,
    status tinyint not null,
    pay_time datetime null,
    create_time datetime not null,
    update_time datetime not null,
    deleted tinyint not null default 0,
    version int not null default 0,
    unique key uk_order_no(order_no),
    key idx_user_time(user_id, create_time),
    key idx_status_time(status, create_time)
) engine = InnoDB default charset = utf8mb4;
```

这里有几个底层细节值得顺手看明白：`engine = InnoDB` 决定了数据按主键聚簇存储在 16KB 的 B+Tree 页里，并支持行级锁和事务；`utf8mb4` 完整支持 4 字节 UTF-8 字符（包括 Emoji 和生僻字），而旧的 `utf8`（即 `utf8mb3`）遇到 Emoji 会直接报错或截断；`version` 预留给乐观锁控制，`uk_order_no` 既是点查索引，也是并发写入防重的最后防线。

## 字段类型与主键选型

字段类型不仅影响磁盘空间，还直接影响 **InnoDB Buffer Pool（缓冲池）里单页能塞下多少行**。行越紧凑，单次磁盘 I/O 读进内存的记录就越多，B+Tree 高度也越低。

| 业务数据 | 推荐类型 | 工程与底层考量 |
| --- | --- | --- |
| 主键 | `bigint` | 8 字节定长，自增 ID 或雪花 ID 都能装下，二级索引里存主键值时开销可控 |
| 金额 | `decimal(18,2)` | 定点数按十进制字符串压缩存储，精确无舍入误差；绝不用二进制浮点 `double` / `float` |
| 状态 | `tinyint` / `smallint` | 1~2 字节，Java 侧用枚举类映射，避免魔法数字散落 |
| 时间 | `datetime` | 范围覆盖 1000~9999 年，不受 2038 年问题影响，业务语义直观 |
| 逻辑删除 | `tinyint` | `0` 表示未删，`1` 表示已删，配合 `not null default 0` |
| 短文本 | `varchar(N)` | 按业务上限设合理长度，排序/临时表在内存中会按声明的最大长度分配缓冲区 |
| 长文本 | `text` | 超过页内阈值会触发 InnoDB **行溢出（Off-Page）**，绝不放进高频列表查询 |
| 扩展数据 | `json` | 适合快照、回调报文等非结构化扩展，不适合作为高频 `WHERE` 过滤条件 |

日常约束建议：能 `not null` 就给默认值（`NULL` 值在 InnoDB 行格式中需要额外的 NULL 值位图，且在 `!=`、`COUNT(col)` 和唯一索引上容易踩坑）；状态字段写清 `COMMENT`；金额、库存、积分严禁使用浮点数；大字段拆表或详情页延迟加载。

### 为什么主键要和业务单号分离

InnoDB 的聚簇索引按主键顺序组织整行数据，所有二级索引的叶子节点存的也是**主键值**。因此主键的选择会放大到整张表的所有索引上：

| 主键方案 | 优点 | 底层与工程代价 |
| --- | --- | --- |
| 自增 ID (`auto_increment`) | 8 字节短小，严格顺序追加写入，几乎不触发 B+Tree 页分裂 | 分库分表需要步长或号段协调；直接暴露给前端会泄露业务单量 |
| 雪花 ID (Snowflake) | 分布式无中心生成、整体趋势递增，对聚簇索引插入较友好 | 强依赖机器时钟（时钟回拨需处理），64 位长整型前端 JS 需转字符串防精度丢失 |
| UUID | 全局唯一、不依赖中心节点 | 36 字符（或 16 字节二进制）体积大导致所有二级索引膨胀；完全随机写入会频繁触发 B+Tree **页分裂（Page Split）** 与磁盘随机 I/O |
| 业务单号 | 人类可读、自带业务语义 | 长度较长且可能因业务规则调整而变化，修改主键等价于“删旧行 + 插新行”并重写全部二级索引 |

因此最稳妥的组合是：**内部主键统一用 `bigint`（自增或雪花 ID），对外展示和业务追踪用独立的 `order_no` 并加 `unique key`**，绝不拿手机号、邮箱、用户名当主键。

## 索引设计：严格服务真实 SQL

索引不是“给可能查的字段都建一个”，而是每一条索引都要能指出它服务的具体 SQL。

比如前台查询用户订单列表：

```sql
select id, order_no, amount, status, create_time
from t_order
where user_id = 10001
  and deleted = 0
order by create_time desc
limit 20;
```

为了让等值过滤和倒序排序一气呵成、避免额外的文件排序，对应的联合索引是：

```sql
create index idx_user_deleted_time on t_order(user_id, deleted, create_time);
```

再看后台按状态和时间区间筛选订单：

```sql
select id, order_no, user_id, amount, status, create_time
from t_order
where status = 1
  and create_time >= '2026-06-01 00:00:00'
  and create_time < '2026-06-02 00:00:00'
order by create_time desc
limit 20;
```

对应的索引就是 `create index idx_status_time on t_order(status, create_time);`。

建索引要守住四条底线：没有真实查询场景的索引不建；写多读少的流水表索引要克制（每多一个二级索引，`INSERT`/`UPDATE`/`DELETE` 就要多维护一棵 B+Tree）；业务唯一性优先交给唯一索引兜底；像 `deleted`、`gender` 这种只有两三个枚举值的低选择性字段，单独建索引往往因为回表成本太高而被优化器直接放弃，通常只适合放进联合索引里配合高选择性字段使用。

### 联合索引列顺序与覆盖索引

联合索引在 B+Tree 里是**按从左到右的字典序**排列的。对于 `idx_user_status_time(user_id, status, create_time)`：

- `where user_id = ? and status = ? order by create_time desc` 可以完整命中前缀并直接利用索引有序性拿前 20 条。
- `where user_id = ?` 能命中左前缀。
- 只查 `where status = ?` 则无法利用最左列 `user_id` 做定位（除非数据量极小触发松散扫描或全索引扫描）。

排联合索引列顺序的通用规律是：**等值条件列放前面 -> 范围条件列或排序列放后面**。比如 `where user_id = ? and status = ? and create_time >= ? order by create_time desc`，把 `user_id`、`status` 放前面做等值收敛，把 `create_time` 放最后同时承接范围过滤和排序。因为一旦遇到范围条件（`>`、`<`、`between`），该列之后的字段在 B+Tree 里就不再全局有序，无法继续用于索引树定位（只能借助索引下推 ICP 在存储引擎层顺带过滤）。

如果某条高频 SQL 返回的列很少，还可以进一步利用**覆盖索引**：

```sql
select id, order_no, status, create_time
from t_order
where user_id = ?
order by create_time desc
limit 20;

-- 索引叶子节点本身自带主键 id，若把 order_no、status 也包含进来即可免去回表
create index idx_user_time_cover
on t_order(user_id, create_time, id, order_no, status);
```

覆盖索引能省掉拿着主键去聚簇索引做随机 I/O 回表的开销，但绝不能为了追求覆盖把十几个字段全塞进索引——索引体积膨胀会挤占 Buffer Pool 内存、拖慢写入速度，只给高频、稳定、收益明确的查询做覆盖索引即可。

## 用 `EXPLAIN` 验证执行计划与避开索引失效

索引建完之后，不要凭直觉觉得“应该走索引了”，必须跑一次 `EXPLAIN` 验证 MySQL 优化器最终选择的执行计划：

```sql
explain
select id, order_no, amount
from t_order
where user_id = 10001
order by create_time desc
limit 20;
```

最核心要盯住五个字段：

| 字段 | 排查重点 |
| --- | --- |
| `type` | 访问类型：是否退化成了 `ALL`（全表扫描），理想情况是 `const`、`eq_ref`、`ref`、`range` |
| `possible_keys` | 优化器认为理论上可用的候选索引集合 |
| `key` | 经过成本计算后实际选中的索引 |
| `rows` | 预估需要扫描的行数，这是评估查询代价的核心指标 |
| `Extra` | 附加执行信息：是否出现 `Using filesort`（额外排序）、`Using temporary`（临时表）、`Using index`（覆盖索引） |

日常排查按五步走：先看 `key` 有没有命中预期索引 -> 看 `rows` 是否明显过大 -> 看 `Extra` 有没有 `Using filesort` -> 检查 `WHERE` 条件写法是否破坏了索引有序性 -> 看返回列是否触发了大量回表。另外看到 `Using filesort` 不用立刻恐慌，如果过滤后只剩几十行，内存里排个序不到 1 毫秒，完全可以接受；真正危险的是扫描几万行后再落盘排序。

### 五种最容易把索引写废的 SQL

1. **函数包裹索引列**：`where date(create_time) = '2026-06-01'` 会破坏 B+Tree 有序性，优化器只能放弃定位。改成等价的范围查询：`where create_time >= '2026-06-01 00:00:00' and create_time < '2026-06-02 00:00:00'`。
2. **左模糊匹配**：`where username like '%alice'` 无法确定 B+Tree 的查找起点，只能全扫。前缀匹配 `like 'alice%'` 才能走索引范围扫描；如果业务真的需要任意包含搜索，小表可以限制范围兜底，中等数据量可考虑前缀/倒排表，大数据量直接上 Elasticsearch / OpenSearch，绝不在核心高频接口里硬写 `%keyword%`。
3. **隐式类型转换**：比如 `user_id` 是 `bigint` 却传了字符串 `where user_id = '10001'`，或者更致命的反过来——索引列是 `varchar` 却传了数字 `where order_no = 10001`。MySQL 比较字符串与数字时会把字符串强转成浮点数，相当于在 `varchar` 索引列上包了一层 `CAST(order_no AS DOUBLE)`，索引直接失效。
4. **对索引列做算术运算**：`where amount + 10 > 100` 同样破坏索引有序性，应把计算移到常量侧：`where amount > 90`。
5. **低选择性字段单独建索引**：如 `where deleted = 0`，命中率超过全表 20%~30% 时，优化器算下来“走二级索引 + 大量随机回表”比直接顺序全表扫描还慢，会主动放弃索引。

## 深分页为什么会拖垮数据库

后台和列表页最常见的慢 SQL 之一是深分页：

```sql
select id, order_no, amount, create_time
from t_order
where user_id = 10001
order by id
limit 100000, 20;
```

`limit 100000, 20` 并不是“直接跳到第 100001 行”，而是 MySQL 必须先顺着索引查出 100020 条记录（如果没覆盖索引，还要回表 100020 次），然后把前 100000 条全部扔掉，只返回最后 20 条。偏移量越大，浪费的回表和 CPU 越多。

工程上更稳的解法是**游标分页（Seek Pagination）**——把上一页最后一条的主键或时间带回来做起点，利用 B+Tree 直接定位：

```sql
-- 按主键正序游标分页
select id, order_no, amount, create_time
from t_order
where user_id = 10001
  and id > 900000
order by id
limit 20;

-- 按时间倒序游标分页
select id, order_no, amount, create_time
from t_order
where user_id = 10001
  and create_time < '2026-06-01 12:00:00'
order by create_time desc
limit 20;
```

如果管理后台产品需求必须支持任意跳页，也要组合四道防线：限制最大可翻页数、强制带时间或状态搜索条件缩小范围、先走覆盖索引只查出 20 个 `id` 再关联回表（延迟关联）、或者把翻十万页的需求改造成异步导出任务。

## 事务边界、隔离级别与条件更新

在 Spring 后端里，事务边界统一收口在 Service 层：

```java
@Service
public class OrderServiceImpl implements OrderService {

    @Override
    @Transactional(rollbackFor = Exception.class)
    public Long createOrder(CreateOrderCommand command) {
        Long orderId = orderRepository.create(command);
        stockRepository.freeze(command.skuId(), command.quantity());
        return orderId;
    }
}
```

这里出现的两个核心注解和底层机制要搞清楚：

- **`@Service`**：把 `OrderServiceImpl` 注册为 Spring Bean，Spring 容器启动时会基于 AOP（JDK 动态代理或 CGLIB 字节码增强）为它生成代理对象。
- **`@Transactional(rollbackFor = Exception.class)`**：声明式事务的核心注解。外部调用代理对象的 `createOrder` 时，Spring 的 `TransactionInterceptor` 会拦截方法，通过 `PlatformTransactionManager` 从连接池借出一条 JDBC `Connection`，将其绑定到当前线程的 `ThreadLocal`（由 `TransactionSynchronizationManager` 管理）并执行 `setAutoCommit(false)`。**为什么必须显式写 `rollbackFor = Exception.class`？** 因为 Spring 默认只在抛出 `RuntimeException` 或 `Error` 时才回滚，一旦方法抛出受检异常（如 `IOException` 或自定义受检业务异常），默认配置竟然会直接提交事务，造成订单建了但库存没扣的数据撕裂。

事务内只做纯粹的数据库读写（写业务表、写本地消息表 Outbox、更新状态），**严禁在事务里夹杂远程 HTTP 调用、同步等待 MQ 响应、大文件处理、大循环逐条写或人工等待**。因为事务一日不提交，这条 JDBC 连接就一直无法归还连接池，且事务持有的 InnoDB 行锁也一直不释放——下游接口一旦抖动 3 秒，整个系统的数据库连接池就会在瞬间被耗尽。

### 隔离级别与条件更新兜底并发

SQL 标准定义了三类并发读异常：

| 异常现象 | 含义 |
| --- | --- |
| 脏读 | 读到了其他事务尚未提交的修改（对方一旦回滚，读到的就是假数据） |
| 不可重复读 | 同一个事务里两次读取同一行，期间被别的事务修改并提交，导致两次结果不一致 |
| 幻读 | 同一个事务里按相同条件两次范围查询，期间被别的事务插入了新行，导致多出“幻影行” |

InnoDB 默认隔离级别是 `REPEATABLE READ`（可重复读），普通 `SELECT` 走 MVCC 快照读，不加锁；`UPDATE` / `DELETE` / `SELECT ... FOR UPDATE` 走当前读，会加行锁。

在真实业务并发里，比“背隔离级别定义”更有用的是**用一条带状态条件的 `UPDATE` 原子性地兜住并发冲突**，而不是“先 `SELECT` 查状态，在 Java 里 `if` 判断，再 `UPDATE`”。

比如订单取消：

```sql
update t_order
set status = 3,
    update_time = now()
where id = 10001
  and status = 1;
```

Java 侧直接校验受影响行数（`affected rows`）：

```java
int rows = orderMapper.cancel(orderId, OrderStatus.CREATED, OrderStatus.CANCELED);
if (rows != 1) {
    throw new BizException(ErrorCode.ORDER_STATUS_CHANGED);
}
```

同样，库存扣减也可以直接把防超卖条件写进 `WHERE`：

```sql
update sku_stock
set available_stock = available_stock - #{quantity}
where sku_id = #{skuId}
  and available_stock >= #{quantity};
```

底层原理在于：InnoDB 执行 `UPDATE` 时会先对目标索引记录加**排他行锁（X Lock）** 并读取最新已提交版本（当前读）。如果支付线程和取消线程同时修改 `id = 10001`，第二个线程会被行锁阻塞，等第一个线程提交并把 `status` 改成 `2` 后，第二个线程醒来重新校验 `status = 1` 不满足，受影响行数直接返回 `0`，完美阻止双重成功。

## 行锁陷阱与死锁排查

很多开发者误以为“InnoDB 是行锁，每次 `UPDATE` 只锁一行”。实际上，**InnoDB 的行锁是加在索引记录上的，而不是直接加在表数据行上的**。

看这条看似无害的更新：

```sql
update t_order
set status = 3
where order_no = 'NO10001';
```

如果 `order_no` 上**没有建索引**，InnoDB 只能走聚簇索引做全表扫描。在默认的可重复读（RR）隔离级别下，扫描过的每一条记录以及记录之间的间隙都会被加上临键锁（Next-Key Lock），锁范围瞬间扩大到整张表，等价于变相锁表。补上唯一索引 `alter table t_order add unique key uk_order_no(order_no);` 后，再配合条件更新 `where order_no = 'NO10001' and status = 1`，InnoDB 就能精准锁定单条索引记录。

### 遇到死锁怎么查、怎么修

当两个事务互相持有对方需要的锁时，InnoDB 的死锁检测机制（等待图 Wait-for Graph）会主动回滚其中一个代价较小的事务，并向客户端抛出死锁异常。遇到死锁不要只写一句“重试一下”就蒙混过关，先拿到现场日志：

```sql
show engine innodb status;
```

重点盯住输出里的 `LATEST DETECTED DEADLOCK` 段落，逐项核对：是哪两个事务（`TRANSACTION 1` / `TRANSACTION 2`）、各自正持有什么锁（`HOLDS THE LOCK(S)`）、各自在等什么锁（`WAITING FOR THIS LOCK TO BE GRANTED`）、分别执行了哪条 SQL、以及两边的加锁顺序是否相反。

根治死锁靠四招：**所有事务按固定顺序更新多张表、批量更新前先按主键 ID 升序排序、给 `WHERE` 条件补齐合适索引避免锁范围膨胀、把慢操作移出事务缩短持锁时间**。在这些架构修补的基础上，再在入口处做有上限、带退避和日志的死锁重试：

```java
for (int attempt = 1; attempt <= 3; attempt++) {
    try {
        return orderService.cancelOrder(command);
    } catch (DeadlockLoserDataAccessException exception) {
        if (attempt == 3) {
            throw exception;
        }
        Thread.sleep(50L * attempt);
    }
}
```

这里捕获的 **`DeadlockLoserDataAccessException`** 是 Spring Data Access 模块提供的标准异常（继承自 `ConcurrencyFailureException`）。底层 MySQL JDBC 驱动收到 InnoDB 返回的错误码 `1213`（`ER_LOCK_DEADLOCK`）时会抛出 `SQLException`，Spring 的 `SQLErrorCodeSQLExceptionTranslator` 会将其统一翻译成 `DeadlockLoserDataAccessException`，这样业务代码就不需要硬编码 MySQL 专属的错误码，也能精准识别出“被 InnoDB 选作死锁牺牲品而回滚的事务”并安全发起重试。

## 线上慢查询的八步排查路径

接口突然变慢怀疑是数据库拖累时，按固定顺序缩小范围，避免一上来就盲目加索引：

<NoteFlow :steps="[
  { title: '1. 抓慢 SQL 与真实参数', desc: '从慢查询日志、APM 链路追踪或 show full processlist 拿到完整 SQL 与线上参数。' },
  { title: '2. 摸清数据量级', desc: '确认表总行数以及 WHERE 条件过滤后的大致行数，排除业务全量拉取。' },
  { title: '3. 跑 EXPLAIN 看执行计划', desc: '结合 show index from t_order 核对 key、rows、type 与 Extra。' },
  { title: '4. 查索引失效与回表', desc: '排查函数包裹、隐式类型转换、左模糊、范围截断或 SELECT * 导致的大量回表。' },
  { title: '5. 改写 SQL 或调整索引', desc: '调整联合索引列顺序、用延迟关联或游标改写深分页。' },
  { title: '6. 跳出 SQL 做架构分流', desc: '评估接口是否需要裁剪返回字段、拆成两次查询、加缓存、改异步导出或引入搜索引擎。' }
]" />

排查现场最常用的三条诊断命令：

```sql
show full processlist;

explain select ...

show index from t_order;
```

## Java 接入：MyBatis、HikariCP 与缓存一致性

### MyBatis / MyBatis-Plus 的分工边界

简单单表条件查询用 MyBatis-Plus 的 `LambdaQueryWrapper` 很顺手，因为方法引用（如 `OrderEntity::getUserId`）会在编译期做类型检查，底层通过解析 `SerializedLambda` 提取字段名，避免手写字符串列名拼错：

```java
LambdaQueryWrapper<OrderEntity> wrapper = Wrappers.lambdaQuery(OrderEntity.class)
    .eq(OrderEntity::getUserId, userId)
    .eq(OrderEntity::getDeleted, 0)
    .orderByDesc(OrderEntity::getCreateTime);
```

其中 **`Wrappers`** 是 MyBatis-Plus 的静态工具类，负责创建各类条件构造器；**`LambdaQueryWrapper<T>`** 会把链式调用的 `.eq()`、`.orderByDesc()` 拼接成参数化的 `WHERE` / `ORDER BY` 片段（底层使用 JDBC `PreparedStatement` 占位符 `?` 防止 SQL 注入）。

但一旦涉及多表 `JOIN`、复杂动态筛选或需要精确控制索引提示与返回列，就必须果断放进 Mapper XML，不要把复杂逻辑塞进二十行嵌套 Wrapper 里：

```xml
<select id="selectOrderPage" resultType="com.example.order.vo.OrderListVO">
    select
        o.id,
        o.order_no,
        o.amount,
        o.status,
        u.nickname as user_nickname
    from t_order o
    left join t_user u on u.id = o.user_id
    where o.deleted = 0
    <if test="query.status != null">
        and o.status = #{query.status}
    </if>
    order by o.create_time desc
</select>
```

对应的 Java Mapper 接口要写清注释，标明它依赖哪条索引、面向什么场景：

```java
public interface OrderMapper {

    /**
     * 分页查询后台订单列表。
     *
     * <p>用于管理端组合筛选，SQL 依赖 idx_status_time 索引；列表只返回轻量字段。</p>
     */
    IPage<OrderListVO> selectOrderPage(Page<OrderListVO> page,
                                       @Param("query") OrderPageQuery query);
}
```

这里的几个核心类型各司其职：**`Page<T>`** 与 **`IPage<T>`** 是 MyBatis-Plus 的分页载体，传入 `Page` 后会被 `PaginationInnerInterceptor` 拦截器在执行前自动改写出一条 `COUNT(*)` SQL 和一条带 `LIMIT` 的分页 SQL，并把总条数与记录列表封装回 `IPage`；**`@Param("query")`** 告诉 MyBatis 的 `ParamNameResolver` 在构建参数 Map 时把该参数绑定为 `"query"`，这样 XML 里才能用 `query.status` 取值；XML 里的 `#{query.status}` 会被解析为预编译占位符 `?`，安全防注入。

### HikariCP 连接池的核心参数

Spring Boot 默认内置的 **HikariCP** 是目前 Java 生态性能最高的 JDBC 连接池，核心靠无锁集合 `ConcurrentBag` 和 `FastList` 降低借还连接的竞争开销。常见生产基线配置：

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 20
      minimum-idle: 5
      connection-timeout: 3000
      idle-timeout: 600000
      max-lifetime: 1800000
```

每个参数的真实含义必须清楚：

- **`maximum-pool-size: 20`**：连接池允许同时存在的最大连接数。不要盲目调成 200——数据库连接数过多会导致 MySQL 服务端线程上下文切换剧增、锁争用恶化，反而把整体吞吐拉垮。
- **`minimum-idle: 5`**：池中保持的最小空闲连接数，应对突发流量时无需临时做 TCP + MySQL 握手。
- **`connection-timeout: 3000`**：业务线程等待借出连接的最长毫秒数（3 秒）。超时后会直接抛出 `SQLTransientConnectionException`，实现快速失败，避免 Tomcat 线程池被无限挂死。
- **`idle-timeout: 600000`**：超过 `minimum-idle` 的多余空闲连接存活 10 分钟后被回收。
- **`max-lifetime: 1800000`**：单条连接的最大生命周期（30 分钟）。**这个值必须略小于 MySQL 服务端的 `wait_timeout`**，否则连接被服务端单方面断开后，应用借出来执行 SQL 会报 `Communications link failure`。

排查连接池告警时，重点看六个指标：活跃连接数、等待连接的线程数、获取连接耗时、慢 SQL、是否存在长时间不提交的事务，以及是否漏关连接导致连接泄漏。

### Redis 与 MySQL 的缓存一致性

经典 Cache-Aside（旁路缓存）模式的读写路径非常清晰：

- **读路径**：先查 Redis，未命中再查 MySQL，查到后回填 Redis。
- **写路径**：先更新 MySQL，**等数据库事务提交成功后再删除 Redis 缓存**。

千万不要“先删 Redis -> 再写 MySQL”，因为如果 MySQL 事务回滚，或者删完缓存后、事务提交前有并发读进来，就会立刻把旧数据重新写回缓存，造成长时间脏数据。

在 Spring 事务方法里，用 `TransactionSynchronizationManager` 把删缓存的动作延迟到事务真正提交之后再执行：

```java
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
```

这里用到的两个 Spring 核心类非常关键：**`TransactionSynchronizationManager`** 内部通过 `ThreadLocal<Set<TransactionSynchronization>>` 维护当前线程活跃事务的回调列表；调用 `registerSynchronization` 注册的 **`TransactionSynchronization`** 匿名实现类，会在底层 JDBC `Connection.commit()` 真正落盘成功后，才由 `AbstractPlatformTransactionManager` 触发它的 `afterCommit()` 方法去调用 `redisTemplate.delete(...)`。如果事务回滚，这个方法根本不会执行，彻底避开“事务回滚但缓存已被误删”或“事务未提交前并发读回填旧值”的竞态窗口。

如果业务对一致性要求更高（例如不允许因 Redis 瞬时网络抖动导致删缓存失败），可以升级为**本地消息表（Outbox）方案**：在同一个 MySQL 事务里更新业务表并写入一条 Outbox 记录 -> 事务提交后由异步任务或 Binlog（如 Canal）消费 Outbox 执行缓存删除 -> 失败则按退避策略重试 -> 辅以定时对账补偿。

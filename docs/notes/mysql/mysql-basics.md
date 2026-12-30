---
title: MySQL 入门与基础模型
sidebarTitle: 基础模型
---

# MySQL 入门与基础模型

学 MySQL 最容易走弯路的地方，是一上来就去背几十种 SQL 语法和函数，结果线上遇到慢查询、连接池打满或者并发脏数据时完全不知从哪下手。先把“库、表、行、列、索引、事务、连接、执行链路”这几个基础模型立住，后面学索引原理、MVCC 和锁机制才会一通百通。

## MySQL 在后端架构里的位置

在绝大多数业务系统里，MySQL 承担的是**最终事实来源（Source of Truth）**的角色：订单到底有没有创建成功、用户到底付没付钱、库存还剩几件、优惠券到底发没发出去，全部以 MySQL 落盘提交的数据为准。

周边组件各司其职，但不能替代 MySQL 的一致性兜底：

- **Redis**：扛高频读请求、做热点缓存和轻量计数。
- **MQ**：做异步解耦和流量削峰。
- **Elasticsearch**：承接全文检索、分词和多维复杂聚合。

所以后端写 MySQL 的核心诉求从来不是“能查出来”，而是五个字：**查得准、写得对、并发下不乱、慢了能定位、错了能修复**。

## 从库到事务的最小概念模型

把 MySQL 里的核心概念连成一棵树，对应到真实的电商项目（以 `flashmart` 为例），每一层都有清晰的工程落点：

<NoteTree :nodes="[
  {
    name: 'database（flashmart）',
    note: '业务系统的数据命名空间，对应连接配置与环境隔离',
    children: [
      {
        name: 'table（orders 表）',
        note: '业务对象的结构化存储载体',
        children: [
          { name: 'row（某一笔订单记录）', note: '一条完整的业务事实，对应 InnoDB 聚簇索引里的叶子行' },
          { name: 'column（order_no / user_id / status / create_time）', note: '业务属性与类型约束' },
          { name: 'index（uk_order_no / idx_user_time）', note: '独立维护的 B+Tree 有序目录与唯一性防线' },
          { name: 'transaction（下单 / 支付 / 取消）', note: '一组原子执行、受隔离级别与行锁保护的操作边界' }
        ]
      }
    ]
  }
]" />

### `database`：命名空间与环境隔离

一个 `database`（在 MySQL 里与 `schema` 等价）本质上是一个业务系统的数据命名空间，在磁盘数据目录下通常对应一个独立文件夹：

```sql
create database flashmart default character set utf8mb4;
use flashmart;
```

工程上关于库有四条基本纪律：一个应用默认一个主库，业务没到瓶颈不要过早拆库；开发、测试、预发、生产环境严格物理隔离，绝不共用同一个库；本地库可以随时删表重建，生产库任何 DDL/DML 都必须走变更评审和备份。

在 Spring Boot 里，数据源配置就是通过 JDBC URL 指明要连接哪个主机、端口和 `database`：

```yaml
spring:
  datasource:
    url: jdbc:mysql://localhost:3306/flashmart
    username: root
    password: your-password
```

这里的 `jdbc:mysql://...` 会由 `com.mysql.cj.jdbc.Driver` 解析，建立 TCP 长连接后完成认证并切换到 `flashmart` 默认库。

### `table`、`row` 与 `column`：把业务事实拆干净

一张 **table** 表达一个核心业务对象，一行 **row** 代表一条业务事实（`orders` 的一行是一笔订单，`users` 的一行是一个用户，`product` 的一行是一个商品）。

```sql
create table orders (
    id bigint primary key auto_increment,
    order_no varchar(64) not null,
    user_id bigint not null,
    status varchar(32) not null,
    total_amount decimal(18, 2) not null,
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_orders_order_no (order_no),
    key idx_orders_user_time (user_id, create_time)
) engine = InnoDB default charset = utf8mb4;
```

建表之前必须先回答六个问题：它表达哪个业务对象、主键是什么、业务唯一键是什么、主要按什么条件查、哪些字段会被频繁更新、哪些状态不能被并发改乱。

工程里最常见的反面教材，是把订单主信息、订单明细、支付流水、物流轨迹、优惠券信息全塞进一张大宽表里。结果是单行体积越来越大（一页 16KB 塞不下几行，拖垮列表查询），而且更新物流信息和更新支付状态锁的是同一行数据，彼此互相阻塞。把不同生命周期的对象拆开才稳：

- `orders`：订单主表。
- `order_items`：订单明细表。
- `payment_order`：支付单表。
- `shipment`：发货与物流表。

到字段（**column**）层面，选类型要考虑六个维度：是否允许为空、是否参与查询过滤、是否参与排序、是否参与唯一约束、是否高频更新、未来长度是否会增长。比如金额必须用 `total_amount decimal(18, 2) not null`，绝不用 `double`（二进制浮点数存在精度丢失，`0.1 + 0.2 != 0.3`）；状态字段无论选 `status varchar(32) not null` 还是 `status tinyint not null`，Java 侧都必须用枚举映射，绝不让魔法值散落。

## 主键、唯一键与普通索引的分工

### 主键（Primary Key）

在 InnoDB 存储引擎中，主键不只是“唯一标识一行”那么简单——**整张表的数据文件本身就是按主键顺序组织成一棵聚簇索引 B+Tree 的**。主键必须满足五个条件：唯一、非空、尽量不变、尽量短、适合有序组织。

因此推荐 `id bigint primary key auto_increment`（或雪花 ID）作为内部主键，而把手机号、邮箱、用户名、订单号这些带有业务含义、未来可能变更或长度较长的字段单独作为业务唯一键：`id` 负责数据库内部高效定位，`order_no` 负责对外展示和客服追踪。

### 唯一索引（Unique Key）：并发防重的最终防线

```sql
unique key uk_orders_order_no (order_no)
unique key uk_users_phone (phone)
```

唯一索引的价值远不止加速查询，它最关键的作用是**在并发场景下由数据库引擎强制兜住唯一性**。千万不要只靠应用层“先查再插”：

```java
User user = userMapper.selectByPhone(phone);
if (user == null) {
    userMapper.insert(newUser);
}
```

在高并发下，请求 A 和请求 B 可能同时执行 `selectByPhone` 都拿到 `null`，紧接着双双执行 `insert` 成功，库里就会冒出两条同手机号的脏数据。加上唯一索引后，InnoDB 在插入二级索引时会进行唯一性冲突检查并加锁，第二个请求会直接触发唯一键冲突异常（在 Spring 中被翻译为 `DuplicateKeyException`），从根源上杜绝重复写入。

### 普通索引（Index）：空间换时间的有序目录

索引可以理解为给特定字段额外维护的一份 B+Tree 有序目录。没有索引时，MySQL 只能从聚簇索引的第一页顺序扫到最后一页（全表扫描）；建了 `key idx_orders_user_time (user_id, create_time)` 后，查询 `where user_id = 10001 order by create_time desc limit 20` 就能直接在索引树里快速定位并按序取出前 20 条。

但索引不是免费午餐，每多建一个索引都会带来五项持续开销：额外的磁盘与内存占用、`INSERT` 变慢、`UPDATE` 索引列变慢、`DELETE` 变慢，以及查询优化器选择执行计划的分析成本增加。因此每个索引都必须服务于真实存在的 SQL。

## 事务（Transaction）与连接池（Connection）

### 事务边界

事务保证一组数据库操作要么全部成功提交，要么全部回滚撤销。比如创建订单涉及四步写库——插入 `orders`、批量插入 `order_items`、扣减库存、清理购物车已勾选商品——必须包在同一个事务里：

```java
@Transactional(rollbackFor = Exception.class)
public Long createOrder(CreateOrderCommand command) {
    Long orderId = orderMapper.insertOrder(command);
    orderItemMapper.batchInsert(orderId, command.items());
    stockMapper.deduct(command.items());
    cartMapper.deleteChecked(command.userId());
    return orderId;
}
```

这里的 **`@Transactional(rollbackFor = Exception.class)`** 依靠 Spring AOP 拦截器在方法进入前开启事务、把同一条 JDBC `Connection` 绑定到当前线程，保证四次 Mapper 调用复用到同一个事务上下文里；任何一步抛异常都会触发底层 InnoDB 读取 **Undo Log** 将前面已写入的行全部回滚。事务设计的核心不是注解怎么写，而是**守住边界：事务内只做必要的数据库操作，绝不把远程 HTTP 调用、同步 MQ 等待等慢操作放进去**，否则连接和行锁会被长期占用。

### 连接池（HikariCP）

Java 应用不会每执行一条 SQL 就重新经历 TCP 三次握手和 MySQL 账号认证，而是通过连接池（Spring Boot 默认 **HikariCP**）预先维护一批长连接复用：

<NoteFlow :steps="[
  { title: '借出连接', desc: '业务线程从 HikariCP 池中借出一条空闲 JDBC Connection（若开启事务则绑定到线程）。' },
  { title: '执行 SQL', desc: '通过这条连接向 MySQL Server 发送指令并接收结果集。' },
  { title: '提交或回滚', desc: '事务结束时发出 COMMIT 或 ROLLBACK，释放 InnoDB 行锁。' },
  { title: '归还连接', desc: '调用 close() 并不会真正断开 TCP，而是重置状态后归还回连接池复用。' }
]" />

常见配置：

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 20
      minimum-idle: 5
      connection-timeout: 3000
```

连接池绝不是越大越好。如果数据库 CPU 和磁盘 I/O 只能稳定承载 50 个活跃并发连接，应用层把连接池开到 500 只会让大量查询在数据库内部互相抢 CPU 和锁，彻底把库压垮。线上接口卡住时，顺着四个方向排查：SQL 本身是否慢、事务是否长时间未提交、连接池是否耗尽超时、以及数据库里是否存在行锁/表锁等待。

## 一条 SQL 在 MySQL 内部是怎么跑完的

以一条常见订单查询为例：

```sql
select id, order_no, status
from orders
where user_id = 10001
order by create_time desc
limit 20;
```

MySQL 在架构上分为 **Server 层** 和 **存储引擎层（InnoDB）**，这条 SQL 从客户端发出去到结果返回，要依次经过五个环节：

<NoteFlow :steps="[
  { title: '1. 连接器（Connector）', desc: '校验客户端身份、权限，并维护这条长连接的生命周期。' },
  { title: '2. 解析器（Parser）', desc: '做词法分析与语法分析，把 SQL 字符串拆成抽象语法树（AST），检查表名、列名是否存在。' },
  { title: '3. 优化器（Optimizer）', desc: '基于统计信息估算成本，决定走哪个索引、扫多少行、是否需要额外排序或临时表、是否回表。' },
  { title: '4. 执行器（Executor）', desc: '校验当前用户对表的操作权限，按照执行计划循环调用存储引擎提供的读写接口。' },
  { title: '5. InnoDB 存储引擎', desc: '在 Buffer Pool 缓冲池（未命中则从磁盘加载 16KB 数据页）中按 B+Tree 索引定位并返回行数据。' }
]" />

理解了这个分层，就能明白为什么排查慢 SQL 离不开 `explain select ...`——`EXPLAIN` 展示的正是第 3 步**优化器**最终敲定的执行计划。

## DDL、DML、DQL 与 Java 分层职责

日常打交道的 SQL 按用途分为三类：

- **DDL（数据定义语言）**：修改表和索引结构，如 `create table`、`alter table users add column avatar_url varchar(255)`、`drop table`。工程里 DDL 必须通过 **Flyway** 等数据库版本迁移工具纳入 Git 管理，绝不在生产库临时手工改表。
- **DML（数据操作语言）**：修改表中的数据，即 `insert`、`update`、`delete`。
- **DQL（数据查询语言）**：查询数据，即 `select`。

落到 Java 后端的经典分层中，每一层与 MySQL 的边界要划清：

| 分层 | 核心职责 |
| --- | --- |
| `Controller` | 接收 HTTP 请求、参数基础校验、封装统一响应 |
| `Service` | 编排业务规则、控制 `@Transactional` 事务边界、驱动状态流转 |
| `Mapper` | 编写与执行 SQL、完成 ResultSet 到 Java 实体/VO 的结果映射 |
| `MySQL` | 持久化核心事实、通过主键/唯一索引约束唯一性、通过事务与锁保证并发一致性 |

不要把复杂的业务判断全塞进 Mapper SQL 里。以订单支付为例：Service 层负责校验订单状态是否合法、是否超过支付截止时间，而 Mapper 层负责执行带状态条件的 `UPDATE` 语句在数据库层面原子兜住并发冲突。动笔建表前顺手把表名、核心写入入口、高频查询路径、并发冲突点和必要索引列清楚，比直接堆字段稳得多。

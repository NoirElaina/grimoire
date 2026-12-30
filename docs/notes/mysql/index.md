---
title: MySQL 总览
sidebarTitle: 专题首页
---

# MySQL 学习笔记

在绝大多数业务系统里，MySQL 都是最终的**事实来源（Source of Truth）**。Redis 可以替它扛高频读，MQ 可以替它做异步削峰，ES 可以替它做全文检索，但“这笔订单到底成没成、库存到底扣没扣、钱到底对不对得上”，最后拍板的依然是 MySQL 里的事务提交结果。

这个专题不按教科书那样罗列零散的 SQL 语法，而是顺着一条真实的后端工程主线推进：从存储引擎与连接模型出发，落到表结构设计、B+Tree 索引与 `EXPLAIN` 诊断、MVCC 与 InnoDB 锁体系、多表联查、线上慢 SQL 排查，最后回到 Java 后端的 MyBatis / HikariCP / Spring 事务与缓存一致性，以及关系型与文档型数据库的选型取舍。

## 知识脉络

<NoteTree :nodes="[
  {
    name: 'MySQL 核心知识图谱',
    note: '以 InnoDB 存储引擎与高并发业务落地为主线',
    children: [
      { name: '基础与边界', note: '工程实践总览、基础概念模型（库/表/行/列/索引/事务/连接）' },
      { name: '表结构设计', note: '通用建表规范、电商 SPU/SKU 与库存拆表实战' },
      { name: '索引与执行计划', note: 'InnoDB 16KB 页与 B+Tree 原理、聚簇/二级/覆盖索引、回表与 EXPLAIN 诊断' },
      { name: '事务与并发锁', note: 'ACID、隔离级别、Undo Log 与 ReadView（MVCC）、行锁/间隙锁/临键锁与死锁' },
      { name: '查询与线上排查', note: '多表联查与驱动表选择、慢查询日志、锁等待与全链路优化路径' },
      { name: 'Java 接入与选型', note: 'MyBatis / HikariCP / Spring 事务边界 / Flyway、MongoDB vs MySQL 取舍' }
    ]
  }
]" />

## 篇目导读

### 基础与工程视角

| 笔记 | 核心内容 |
| --- | --- |
| [MySQL 工程实践总览](/notes/mysql/mysql-engineering) | 从访问路径出发串起建表、索引、事务边界、条件更新、死锁、连接池与缓存一致性 |
| [MySQL 入门与基础模型](/notes/mysql/mysql-basics) | 拆解 database、table、row、column、index、transaction、connection 与一条 SQL 的完整执行链路 |

### 表结构设计

| 笔记 | 核心内容 |
| --- | --- |
| [MySQL 表设计规范](/notes/mysql/table-design) | 访问路径先行、主键与业务单号分离、唯一约束兜底、逻辑删除冲突、大表 DDL 迁移策略 |
| [商品表设计](/notes/mysql/product-table-design) | 电商 SPU/SKU 建模、独立库存表、商品详情与图片拆表，避开宽表锁竞争 |

### 索引与执行计划

| 笔记 | 核心内容 |
| --- | --- |
| [MySQL 索引与 EXPLAIN](/notes/mysql/indexes-explain) | 联合索引最左前缀、LIKE 与隐式类型转换失效、索引下推（ICP）与 `EXPLAIN` 逐列拆解 |
| [MySQL 索引原理与回表](/notes/mysql/index-principles-covering) | 16KB 页与 B+Tree 扇出、聚簇索引与二级索引、回表成本、覆盖索引与延迟关联 |

### 事务与锁机制

| 笔记 | 核心内容 |
| --- | --- |
| [MySQL 事务隔离与 MVCC](/notes/mysql/transaction-isolation-mvcc) | ACID 底层日志支撑（Redo/Undo）、四种隔离级别、`ReadView` 可见性算法与快照读/当前读 |
| [MySQL 事务与锁](/notes/mysql/transactions-locks) | 意向锁、记录锁、间隙锁、临键锁（Next-Key Lock）、死锁日志分析与条件更新防并发 |

### 查询优化与慢 SQL 排查

| 笔记 | 核心内容 |
| --- | --- |
| [MySQL 多表联查](/notes/mysql/multi-table-join) | 驱动表与被驱动表、NLJ / BNL / Hash Join、关联分页陷阱与应用层组装取舍 |
| [MySQL 慢 SQL 排查](/notes/mysql/slow-query-troubleshooting) | 慢查询日志定位、`EXPLAIN` 与执行成本、锁等待排查与架构级分流手段 |

### Java 后端接入与数据库选型

| 笔记 | 核心内容 |
| --- | --- |
| [MySQL 与 Java 后端](/notes/mysql/mysql-java-backend) | MyBatis / MyBatis-Plus 边界、HikariCP 参数原理、Spring 事务失效与 Flyway 迁移 |
| [MongoDB 和 MySQL 对比](/notes/mysql/mongodb-vs-mysql) | 关系模型与文档模型在事务、Schema 演进、关联查询和扩展性上的真实取舍 |

## 推荐阅读路径

<NoteFlow :steps="[
  { title: '1. 建立整体边界', desc: '先读《工程实践总览》和《基础模型》，搞清楚 MySQL Server 层、InnoDB 引擎层与 Java 连接池的分工。' },
  { title: '2. 攻克表结构设计', desc: '读《表设计规范》与《商品表设计》，养成先写读写访问路径、再落字段与索引的习惯。' },
  { title: '3. 吃透索引与执行计划', desc: '先看《索引与 EXPLAIN》掌握诊断手段，再看《索引原理与回表》从 16KB 数据页和 B+Tree 层面理解为什么快或慢。' },
  { title: '4. 理解并发、MVCC 与锁', desc: '连读《事务隔离与 MVCC》与《事务与锁》，把快照读、当前读、间隙锁与死锁排查串成闭环。' },
  { title: '5. 落到线上排查与工程选型', desc: '最后看《多表联查》《慢 SQL 排查》《MySQL 与 Java 后端》和《MongoDB 对比》，打通从代码到生产排障的最后一公里。' }
]" />

## 先把工程边界定清楚

在动手写第一张表之前，先把各个维度最容易出事故的红线记在脑子里：

| 主题 | 工程关注点 |
| --- | --- |
| 基础模型 | `database`、`table`、`row`、`column`、`index`、`transaction`、`connection` 各自对应的运维与排障边界 |
| 表设计 | 字段类型与精度、内部主键与外部业务单号分离、唯一约束、状态机字段、审计字段 |
| 索引 | 严格按高频查询路径设计，关注联合索引列顺序、覆盖索引收益、低选择性字段不要乱建单列索引 |
| SQL | 可读、可解释、可优化，复杂多表查询放到 XML 而不是藏在几十行动态 Wrapper 里 |
| 事务 | 边界尽量短小，锁持有时间要短，远程 HTTP、MQ 发送、文件处理绝不放进数据库事务 |
| 锁 | 明确行锁依赖索引，理解间隙锁带来的锁范围扩大，优先用条件更新兜底并发冲突 |
| 排查 | 熟练结合 `EXPLAIN`、慢查询日志、`show full processlist`、锁等待视图与连接池监控 |
| Java 接入 | 管好 MyBatis SQL 质量、HikariCP 连接数上限、Spring `@Transactional` 边界、Flyway 迁移与缓存一致性 |

## 团队项目开库前先统一的约定

这些小规范在建第一张表时统一好，比后期几百万行数据时再改表结构省事十倍：

- 表名、字段名、索引名统一小写下划线命名规则（如 `uk_` 表示唯一索引，`idx_` 表示普通索引）。
- 主键生成策略统一（单库自增 `bigint` 还是分布式雪花 ID）。
- 审计时间字段统一使用 `create_time`、`update_time`。
- 逻辑删除字段统一规则（`deleted` 或 `deleted_at`），并提前定好与唯一索引冲突的处理方案。
- 状态字段统一用 Java 枚举映射，建表注释写清每个值的业务含义。
- 金额字段统一精度（`decimal(18, 2)` 或统一存“分”的 `bigint`）。
- 分页和排序规则统一（深分页用游标或延迟关联，避免无限制 `offset`）。
- Spring 事务注解 `@Transactional` 统一放在 Service 层入口并显式指定 `rollbackFor = Exception.class`。

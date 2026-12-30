---
title: Spring Boot Flyway 数据库迁移
sidebarTitle: Flyway 数据库迁移
---

# Spring Boot Flyway 数据库迁移

如果一个团队还在靠群里发 `.sql` 文件、人工登录测试库和生产库粘贴执行来维护表结构，迟早会踩进同一个泥潭：本地加了字段测试库忘了加、生产漏建了联合索引、历史库和新搭的环境结构对不上。**Flyway** 解决的正是这个问题——它把数据库结构变更（建表、加字段、建索引、基础字典初始化）像业务代码一样纳入 Git 版本控制，按严格版本号顺序自动执行并留下不可篡改的审计历史。

## 工作原理与 Spring Boot 启动时序

在 Spring Boot 中集成 Flyway 后，它会在应用启动早期、持久化框架（MyBatis / JPA）开始工作之前自动接管数据库迁移：

<NoteFlow :steps="[
  {
    title: '1. 创建数据源 (DataSource)',
    tag: '基础设施就绪',
    desc: 'Spring Boot 完成数据库连接池初始化，拿到目标库连接。'
  },
  {
    title: '2. 校验与比对迁移历史',
    tag: 'flyway_schema_history',
    desc: 'Flyway 检查库中是否存在 flyway_schema_history 表（首次运行自动创建），并逐一校验已执行历史脚本的 checksum 是否被篡改。'
  },
  {
    title: '3. 按版本号顺序执行新增脚本',
    tag: 'db/migration/V*.sql',
    desc: '扫描 classpath:db/migration 目录，按版本号从小到大执行尚未应用过的迁移脚本，并将版本、文件名、checksum、耗时与成功状态写入历史表。'
  },
  {
    title: '4. 初始化业务层并启动 Web 服务',
    tag: 'Fail-Fast 保护',
    desc: '只有迁移全部通过，MyBatis / JPA 等后续 Bean 与 Tomcat 才会继续启动；若迁移失败则直接中止启动，避免带着残缺表结构上线。'
  }
]" />

这种把代码版本和表结构版本强绑定的设计，对 [MyBatis-Plus](/notes/java-backend/mybatis-plus) 这类不会自动建表的框架尤其友好；如果项目同时使用 JPA/Hibernate，也**绝不要在生产依赖 `spring.jpa.hibernate.ddl-auto=update`**（变更过程不透明、无法 Code Review、容易意外改错列类型），而应将 `ddl-auto` 设为 `validate`，让表结构完全由 Flyway 的显式 SQL 掌控，JPA 仅负责启动期核对实体与表是否一致。

## 依赖配置与脚本命名规范

依赖引入需贴合当前 Spring Boot 大版本：Spring Boot 3.x 通常引入 `org.flywaydb:flyway-core` 及对应数据库方言模块（MySQL 用 `flyway-mysql`，PostgreSQL 用 `flyway-database-postgresql`）；Spring Boot 4.x 则可直接使用官方提供的 `spring-boot-starter-flyway`。

标准配置放在 `application.yml` 中，生产环境务必关闭高危的 `clean` 能力：

```yaml
spring:
  flyway:
    enabled: true
    locations: classpath:db/migration
    baseline-on-migrate: false   # 仅旧库首次接入时临时开启
    validate-on-migrate: true    # 启动前强制校验历史脚本 checksum
    clean-disabled: true         # 严禁误触发清空整个 schema
```

迁移脚本默认存放在 `src/main/resources/db/migration`（测试专用造数脚本务必隔离在 `src/test/resources/db/migration`，绝不把 demo 测试数据带进生产迁移）。Flyway 支持两种核心脚本命名：

- **版本化迁移（Versioned Migration）**：格式为 **`V版本号__描述.sql`**，注意版本号和描述之间必须是**两个下划线 `__`**（写成单下划线 `V1_init.sql` 或双横杠 `V1--init.sql` 都会导致 Flyway 无法识别）。例如 `V1__init_schema.sql`、`V2__insert_basic_data.sql`、`V4_1__add_order_index.sql`。每个版本脚本在同一个库中只会执行一次。
- **可重复迁移（Repeatable Migration）**：格式为 **`R__描述.sql`**（无版本号，如 `R__refresh_view.sql`）。每当文件内容变化导致 checksum 改变时，Flyway 都会重新执行它。只适合视图、存储过程、函数等幂等重建对象，绝不能用于建表或业务数据变更。

至于 Flyway 的 Undo Migration，属于付费特性且现实中删表/改列很难自动无损回滚，工程上不依赖它，而是坚持**前置 Review + 向前兼容 + 出错发新版本修复脚本**。

## 历史表、Checksum 铁律与旧库接入

`flyway_schema_history` 表记录了 `installed_rank`、`version`、`description`、`script`、`checksum`、`installed_on`、`execution_time` 和 `success` 等完整元数据。切忌手工修改生产库的这张表。

Flyway 最核心的保护机制是 **Checksum 校验**：脚本一旦执行成功，它的内容哈希就会被记进历史表。如果事后有人回头修改了已经提交并在测试/生产库跑过的 `V3__add_order_field.sql`，下次启动 Flyway 会立刻抛出 `Validate failed: Migration checksum mismatch` 拒绝启动。这逼着团队遵守一条黄金纪律：**已经在任何共享环境执行过的 `V` 脚本严禁修改；发现字段类型写错或漏建索引，一律新增 `V4__fix_xxx.sql` 向前修复**。只有尚未推到共享环境、仅在自己本地跑过的脚本，才允许删库重来或确认后用 `flyway repair` 修复本地元数据。

对于已经存在大量历史表的老项目首次接入 Flyway，不能直接从 `V1` 重建表，可临时配置 `baseline-on-migrate: true` 与 `baseline-version: 1`，把当前线上库状态打上版本 1 的基线标记，此后所有增量结构变更从 `V2` 开始纳管。基线建立完成后，建议将 `baseline-on-migrate` 改回 `false`。

如果使用 Flyway CLI 配合 CI/CD 发布流水线（不少大型团队不允许生产应用启动时自动跑 DDL，而是由发布流水线独立执行迁移），常用命令包括 `flyway info`（查状态）、`flyway validate`（校验）、`flyway migrate`（执行迁移）、`flyway repair`（修复元数据）以及**生产严禁执行的 `flyway clean`**（会清空整个 Schema）。

## 生产级表结构演进与团队协作纪律

线上发版通常是滚动发布，老版本应用和新版本应用会在几分钟内同时在线。因此生产迁移必须具备**向前兼容**和**低风险**思维（结合 [MySQL 工程实践](/notes/mysql/mysql-engineering)）：

1. **新增非空字段分四步走**：假设要给订单表加 `pay_expire_time` 和 `close_deadline_time`（用于 [订单支付超时关闭](/notes/java-backend/order-timeout-close)），千万不要一上来直接 `ADD COLUMN ... NOT NULL` 把存量旧数据卡死，而应当：**先加 `NULL` 字段 → 回填历史存量数据 → 再改为 `NOT NULL` → 最后建联合索引**。如果老表数据量上千万，更不能在一条迁移脚本里直接 `UPDATE huge_table`，而应拆成“脚本只加 nullable 列 → 代码双写 + 后台任务分批回填 → 确认无空值后发下一版迁移加 `NOT NULL`”。
2. **大表加索引评估在线 DDL**：对千万级大表执行 `CREATE INDEX` 前，必须确认 MySQL 版本支持的 Online DDL 算法，必要时安排在低峰期或借助 `pt-online-schema-change` / `gh-ost` 执行，避免锁表阻塞线上交易。
3. **小步拆分与版本号防撞车**：不要把建订单表、改用户表、插权限数据全塞进一个 `V10__big_update.sql`，按领域拆成独立小脚本，失败时才好定位。多人并行开发分支时，合并前务必 `ls src/main/resources/db/migration` 检查是否撞号（两人同时写了 `V8__xxx.sql` 会直接报错），若重复则顺延其中一个版本号。
4. **严格区分基础字典与测试造数**：像管理员角色、系统配置项这类生产必需的基础字典可以放进 `V2__insert_basic_data.sql`；而 demo 用户、测试商品绝不能混入主迁移目录。

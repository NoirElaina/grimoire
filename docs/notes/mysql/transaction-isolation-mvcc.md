---
title: MySQL 事务隔离与 MVCC
sidebarTitle: 事务隔离与 MVCC
---

# MySQL 事务隔离与 MVCC

事务从来不是贴一个 `@Transactional` 注解就能高枕无忧的语法问题。它本质上解决两件事：**一组 SQL 要么全部生效、要么全部撤销；多个事务并发执行时，彼此看到的数据要尽可能像串行执行一样合理，同时又不能把并发性能锁死**。

在 MySQL InnoDB 存储引擎里，把这套机制吃透只需要顺着三条线：**ACID 的底层日志支撑 -> 隔离级别与并发异常 -> MVCC（隐藏列 + Undo Log + ReadView）与快照读/当前读的分界**。

## ACID 不是口号，背后各有底层支柱

| 特性 | 含义 | 工程场景 | InnoDB 底层实现机制 |
| --- | --- | --- | --- |
| **Atomicity（原子性）** | 事务内操作要么全成功，要么全回滚 | 创建订单、写明细、扣库存必须同生共死 | 依靠 **Undo Log（回滚日志）** 记录修改前镜像，回滚时按逆序恢复 |
| **Durability（持久性）** | 一旦 `COMMIT` 成功，即使宕机数据也不丢 | 支付成功提交后机器断电，重启后订单仍为已支付 | 依靠 **Redo Log（重做日志）** + WAL 预写日志机制（配合双写缓冲与 Binlog 两阶段提交） |
| **Isolation（隔离性）** | 并发事务之间不能互相干扰 | A 事务未提交的扣款，B 事务不能提前读到 | 依靠 **MVCC（无锁读隔离）** + **行锁/间隙锁（写隔离）** |
| **Consistency（一致性）** | 事务前后数据始终满足业务与数据库约束 | 转账前后双方总余额守恒 | 终极目标：由原子性、隔离性、持久性 + 唯一/非空约束 + 应用层业务校验共同保证 |

写任何一段事务代码前，先问自己四个问题：哪些 SQL 必须原子提交、哪些约束必须交给数据库兜底、并发下允许读到什么版本、提交后如何保证可恢复。

## 五类并发异常与四种隔离级别

并发事务如果不加隔离，会依次冒出五种经典异常：

| 并发异常 | 表现 |
| --- | --- |
| **脏读（Dirty Read）** | 读到了其他事务**尚未提交**的数据，对方一旦回滚，你读到的就是空气 |
| **不可重复读（Non-Repeatable Read）** | 同一事务内两次读同一行，期间被别的事务 `UPDATE` 并提交，两次读到不同值 |
| **幻读（Phantom Read）** | 同一事务内按相同范围条件查两次，期间被别的事务 `INSERT` / `DELETE` 并提交，结果集多出或少了“幻影行” |
| **丢失更新（Lost Update）** | 两个事务都读到旧值 `100`，各自在内存算完后写回，后提交的覆盖了先提交的修改 |
| **写偏斜（Write Skew）** | 两个事务各自读到满足全局约束的条件，随后分别修改不同的行并提交，合起来破坏了全局约束 |

SQL 标准定义了四个隔离级别，在**数据一致性**和**并发吞吐量**之间做阶梯式权衡：

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | 工程定位 |
| --- | --- | --- | --- | --- |
| `READ UNCOMMITTED` | 可能 | 可能 | 可能 | 几乎不在业务系统使用 |
| `READ COMMITTED`（RC） | 避免 | 可能 | 可能 | 互联网高并发读写常用，锁范围小（基本无间隙锁） |
| `REPEATABLE READ`（RR） | 避免 | 避免 | InnoDB 靠 MVCC（快照读）+ Next-Key Lock（当前读）解决绝大多数场景 | **MySQL InnoDB 默认级别**，核心交易常用 |
| `SERIALIZABLE` | 避免 | 避免 | 避免 | 普通 `SELECT` 也会自动加共享锁，并发最差，仅特殊强一致或排查时使用 |

查看当前 MySQL 实例的隔离级别：

```sql
SELECT @@transaction_isolation;
-- 默认返回 REPEATABLE-READ
```

## MVCC 底层揭秘：读写为什么能互不阻塞

如果每次读都要加共享锁、写要加排他锁，数据库在读写混合的高并发下根本跑不动。InnoDB 引入了 **MVCC（Multi-Version Concurrency Control，多版本并发控制）**，核心思想非常优雅：**写操作不直接抹掉旧数据，而是生成带事务编号的新版本并把旧版本串进回滚日志；普通读操作不需要加锁，只需拿着自己的“时间快照”去挑出对自己可见的那个历史版本**。

整套 MVCC 机制由三个零件严密咬合：**行记录隐藏字段、Undo Log 版本链、ReadView 可见性视图**。

### 1. InnoDB 行记录里的三个隐藏字段

聚簇索引的每一行数据里，除了你定义的业务列，InnoDB 还会悄悄塞进两到三个隐藏列：

| 隐藏列 | 字节长度 | 底层作用 |
| --- | --- | --- |
| `DB_TRX_ID`（`trx_id`） | 6 字节 | 最近一次插入或修改该行的事务 ID（全局单调递增） |
| `DB_ROLL_PTR`（`roll_pointer`） | 7 字节 | 回滚指针，指向这条记录上一个历史版本所在的 **Undo Log** 地址 |
| `DB_ROW_ID`（`row_id`） | 6 字节 | 仅当表没有显式定义主键和非空唯一索引时自动生成的隐藏自增主键 |

### 2. Undo Log 版本链

每次事务修改一行数据时，InnoDB 都会先把修改前的旧值写进 Undo Log，然后更新当前行的业务字段、把 `DB_TRX_ID` 改成自己的事务 ID、并把 `DB_ROLL_PTR` 指向刚刚写好的 Undo Log 记录。多次更新后，同一行数据的历史版本就顺着 `roll_pointer` 串成了一条单向链表：

<NoteFlow :steps="[
  { title: '聚簇索引当前行（最新版本）', desc: 'balance = 300 | DB_TRX_ID = 100 | DB_ROLL_PTR -> 指向旧版本' },
  { title: 'Undo Log 旧版本 1', desc: 'balance = 200 | DB_TRX_ID = 90 | DB_ROLL_PTR -> 指向更旧版本' },
  { title: 'Undo Log 旧版本 2', desc: 'balance = 100 | DB_TRX_ID = 80 | DB_ROLL_PTR -> NULL（最早版本）' }
]" />

### 3. `ReadView` 结构体与可见性判定算法

当事务发起普通 `SELECT`（快照读）时，InnoDB 会生成一个 **`ReadView`** 对象（相当于给当前系统里的所有事务拍了一张快照），它内部保存了四个核心属性：

- **`m_ids`**：生成 `ReadView` 这一瞬间，系统里所有**尚未提交的活跃读写事务 ID 列表**。
- **`min_trx_id`**：`m_ids` 中的最小值（即当前最老的活跃事务 ID）。
- **`max_trx_id`**：生成 `ReadView` 时，InnoDB 准备分配给**下一个新事务的 ID**（注意不是 `m_ids` 的最大值，而是全局事务 ID 分配器的高水位线）。
- **`creator_trx_id`**：创建这个 `ReadView` 的当前事务自己的 ID（只读事务在未修改数据前为 `0`）。

拿这条 `ReadView` 去读一行数据时，InnoDB 会取出当前版本的 `trx_id`，严格按四步规则判断它对当前事务是否可见：

1. **`trx_id == creator_trx_id`**：这条记录是当前事务自己改的 -> **可见**。
2. **`trx_id < min_trx_id`**：修改该版本的事务在生成 `ReadView` 之前就已经提交了 -> **可见**。
3. **`trx_id >= max_trx_id`**：修改该版本的事务是在生成 `ReadView` 之后才开启的 -> **不可见**。
4. **`min_trx_id <= trx_id < max_trx_id`**：查一下 `trx_id` 是否在活跃列表 `m_ids` 里：
   - **在 `m_ids` 中**：说明生成 `ReadView` 时那个事务还没提交 -> **不可见**。
   - **不在 `m_ids` 中**：说明那个事务在生成 `ReadView` 前已经提交了 -> **可见**。

如果当前版本不可见，InnoDB 就顺着 `DB_ROLL_PTR` 指针跳到 Undo Log 里的上一个旧版本，重复上述四步判断，直到找到第一个可见版本，或者走到链表尽头说明该行对当前事务不存在。

## RC 和 RR 的本质差别：只在 `ReadView` 的生成时机

很多人觉得 `READ COMMITTED` 和 `REPEATABLE READ` 底层实现完全不同，其实在 InnoDB 里，**两者用的是完全同一套 MVCC 代码，唯一区别就是什么时候创建 `ReadView`**：

- **`READ COMMITTED`（读已提交）**：**每一次**执行普通 `SELECT` 时，都会重新生成一个最新的 `ReadView`。
- **`REPEATABLE READ`（可重复读）**：只在当前事务**第一次**执行普通 `SELECT` 时生成一个 `ReadView`，之后整个事务期间的普通 `SELECT` 全部复用这一张 `ReadView`。

对照下面这个并发时间线就能一眼看透：

<NoteFlow :steps="[
  { title: '1. T1 开启事务并首次读取', desc: 'T1 执行 SELECT balance FROM account WHERE id = 1，读到 balance = 100（此时生成 ReadView）。' },
  { title: '2. T2 修改并提交', desc: 'T2 执行 UPDATE account SET balance = 200 WHERE id = 1 并 COMMIT 提交。' },
  { title: '3. T1 再次执行普通 SELECT', desc: 'RC 模式下生成新 ReadView，T2 已不在 m_ids 中 -> 读到 200；RR 模式下复用旧 ReadView，T2 >= max_trx_id 不可见，顺 Undo Log 找到旧版 -> 仍读到 100。' },
  { title: '4. 若 T1 改为执行当前读', desc: 'T1 执行 SELECT * FROM account WHERE id = 1 FOR UPDATE -> 绕过 ReadView，直接读取最新已提交版本 200 并加排他锁。' }
]" />

## 快照读 vs 当前读：并发控制的分水岭

在 `REPEATABLE READ` 下，必须时刻分清你写的 SQL 是快照读还是当前读：

- **快照读（Snapshot Read）**：普通的 `SELECT * FROM account WHERE id = 1;`。不加锁、走 MVCC、读的是 `ReadView` 里的历史快照版本。
- **当前读（Current Read）**：以下五类语句全部属于当前读，**永远绕过快照去读最新已提交版本，并对扫描到的索引记录加锁**：

```sql
SELECT * FROM account WHERE id = 1 FOR UPDATE;          -- 加排他锁（X Lock）
SELECT * FROM account WHERE id = 1 LOCK IN SHARE MODE;  -- 加共享锁（S Lock，MySQL 8 推荐写作 FOR SHARE）
UPDATE account SET balance = balance - 100 WHERE id = 1;
DELETE FROM account WHERE id = 1;
INSERT INTO account ...;
```

正因为普通 `SELECT` 读的可能是旧快照，**高并发资金扣款、库存扣减绝不能依赖“先快照读判断余额，再在 Java 里算完写回”**，必须直接用当前读形态的条件更新在数据库原子完成：

```sql
UPDATE account
SET balance = balance - 100
WHERE id = 1
  AND balance >= 100;
```

## 隔离级别选型与三个常见认知误区

| 业务场景 | 选型与落地建议 |
| --- | --- |
| 普通查询与管理后台 | `READ COMMITTED` 或默认 `REPEATABLE READ` 均可，团队统一即可 |
| 核心交易写入 | 保持默认 `REPEATABLE READ`，配合行锁、唯一索引与条件更新 |
| 报表批量长查询 | 可在会话级使用 `READ COMMITTED`（甚至只读从库），避免长事务快照拖住 Undo Log 清理 |
| 高并发热点更新 | 不要盲目升级隔离级别；核心是缩短事务、用条件更新、避开无索引导致的间隙锁膨胀 |
| 极少数严格串行需求 | 局部用 `SERIALIZABLE` 或显式 `FOR UPDATE`，绝不全局开启 `SERIALIZABLE` |

最后扫清三个最容易害人写坏代码的误区：

1. **误区一：“默认 RR 就不会有并发覆盖和超卖”**。错。RR 解决的是快照读重复读问题，两个事务同时快照读到 `balance = 100` 再各自更新依然会丢更新或扣成负数；余额、库存必须靠条件更新、行锁、版本号或唯一约束兜底。
2. **误区二：“有了 MVCC 就不需要锁了”**。错。MVCC 只解决了**读写冲突**，让读不阻塞写、写不阻塞读；但**写写冲突**以及当前读依然完全依赖 InnoDB 的行锁、间隙锁和临键锁。
3. **误区三：“事务包得越大越安全”**。恰恰相反。一个长事务迟迟不提交，它的 `ReadView` 就会卡住后台 **Purge 线程**，导致在这个快照之后产生的所有历史 Undo Log 都无法回收，引发回滚段表空间暴涨、版本链变长拖慢全库查询，同时持锁时间拉长成倍推高死锁与连接池耗尽风险。外部 RPC、MQ 发送、文件上传一律放到数据库事务外面。

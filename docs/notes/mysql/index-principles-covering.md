---
title: MySQL 索引原理与回表
sidebarTitle: 索引原理与回表
---

# MySQL 索引原理与回表

索引不是让 SQL 凭空变快的魔法，它的本质是**用额外的有序数据结构，把原本需要扫描整张表的数据量，压缩到只需要读取寥寥几个磁盘数据页**。

在 InnoDB 存储引擎里，吃透索引原理只要牢牢抓住两条铁律：

- **主键索引 = 聚簇索引（Clustered Index）**：B+Tree 的叶子节点直接存**整行完整数据**。
- **二级索引 = 非主键索引（Secondary Index）**：B+Tree 的叶子节点只存**索引列的值 + 对应的主键值**。

后面讲到的回表、覆盖索引、主键长度影响、延迟关联，全部是从这两条底层事实推导出来的。

## 索引带来的收益与代价

| 作用 | 底层收益 |
| --- | --- |
| 减少扫描行数 | 从全表顺序扫描（$O(N)$）变成 B+Tree 对数级定位（通常 3~4 次页读） |
| 支撑排序 | `ORDER BY` 顺序与索引一致时直接按序读取，免去 `Using filesort` |
| 支撑分组 | `GROUP BY` 命中索引顺序时可减少临时表创建 |
| 保证唯一性 | `UNIQUE` 索引在写入时由存储引擎强制校验业务唯一性 |
| 覆盖查询 | 查询所需列全部在索引叶子节点中时，彻底省去回表 |
| 加速关联 | `JOIN` 被驱动表的关联列有索引时，避免嵌套循环退化为全表扫描 |

对应的五项维护代价同样真实：占额外磁盘与 Buffer Pool 内存；每次 `INSERT` / `DELETE` 都要同步修改所有相关索引树；更新索引列可能引发 **B+Tree 页分裂（Page Split）** 与随机 I/O；索引过多会明显拖慢写入吞吐；候选索引太多时，优化器选错索引的概率也会上升。

## MySQL 常见的索引数据结构

不要以为 MySQL 只有一种索引结构，不同引擎和用途底层用的数据结构并不一样：

| 索引类型 | 底层结构 | 典型场景 |
| --- | --- | --- |
| InnoDB 普通/主键/唯一/联合索引 | B+Tree | 绝大多数在线业务表（`engine = InnoDB`） |
| InnoDB `FULLTEXT` | 倒排索引 | 轻量文本分词检索 |
| `SPATIAL` 空间索引 | R-Tree | 地理坐标、多边形空间范围查询 |
| `MEMORY` 引擎 Hash 索引 | 哈希表 | 内存表纯等值查询（不支持范围和排序） |

日常业务表几乎清一色使用 `engine = InnoDB`，因此我们讨论的索引底层几乎都围绕 **InnoDB 的 B+Tree** 展开。

## 为什么 InnoDB 选择 B+Tree 而不是二叉树或 B 树

磁盘数据库优化的核心指标不是“内存里比较了多少次”，而是**磁盘 I/O（数据页访问）的次数**。InnoDB 与磁盘交互的最小单位是**页（Page），默认大小为 16KB**。

如果用红黑树或 AVL 二叉树，每个节点只能分 2 个叉，存 1000 万行数据树高会超过 23 层，意味着查一行最坏要读 23 次磁盘页，性能完全不可接受。因此必须用**多叉平衡树**把树压矮。

<NoteTree :nodes="[
  {
    name: 'InnoDB B+Tree 逻辑层级（单页 16KB）',
    children: [
      {
        name: 'Root Page（根节点页，常驻内存）',
        note: '只存索引键 Key + 6 字节子节点页号指针，扇出可达上千',
        children: [
          {
            name: 'Internal Page（非叶子索引页）',
            note: '同样只存 Key + 页指针，不存整行数据，保证树高通常仅 3~4 层',
            children: [
              { name: 'Leaf Page（叶子数据页，彼此用双向链表相连）', note: '聚簇索引存完整行数据；二级索引存索引列 + 主键值' }
            ]
          }
        ]
      }
    ]
  }
]" />

那为什么同样是多叉树，InnoDB 选 **B+Tree** 而不是 **B 树**？核心差距体现在三点：

| 对比维度 | B 树 | B+Tree |
| --- | --- | --- |
| 真实数据存放位置 | 非叶子节点和叶子节点都存整行数据 | 只有叶子节点存真实数据，非叶子节点只存 Key 和页指针 |
| 单页扇出（Fanout） | 整行数据占满 16KB 页，单页放不了几个 Key | 单条“8 字节 bigint Key + 6 字节页指针”仅 14 字节，16KB 一页能存约 **1170 个指针** |
| 树高与磁盘 I/O | 扇出小导致树更高，磁盘页读取次数更多 | 3 层 B+Tree 就能轻松存下 **2000 万级** 数据（$1170 \times 1170 \times 16 \approx 2190\text{ 万}$，假设每行 1KB） |
| 等值查询稳定性 | 命中上层节点可提前返回，查询耗时波动大 | 每次都走到叶子节点，I/O 次数高度稳定 |
| 范围查询与排序 | 需要在树间做复杂的中序回溯遍历 | 叶子节点按 Key 有序且通过**双向链表**串联，定位起点后顺着链表顺序扫即可 |

看一条按时间区间查订单的 SQL：

```sql
select *
from orders
where create_time >= '2026-06-01'
  and create_time < '2026-06-02';
```

在 B+Tree 里，InnoDB 只需要从根节点向下定位到第一个 `create_time >= '2026-06-01'` 的叶子记录，然后顺着叶子页的双向链表一路向后扫，直到遇到 `>= '2026-06-02'` 停下。这种物理结构天然契合等值查询、范围查询、排序、分页以及联合索引的最左前缀匹配。

## 聚簇索引、二级索引与“回表”的真实成本

### 聚簇索引（Clustered Index）

每张 InnoDB 表**必定有且只有一棵聚簇索引**，它的确定规则严格按优先级走：

1. 表定义了 `PRIMARY KEY`，直接拿主键作为聚簇索引。
2. 没有主键，选第一个**所有列均声明为 `NOT NULL` 的 `UNIQUE` 索引**。
3. 两者都没有，InnoDB 会在内部悄悄生成一个 6 字节的隐藏自增列 `DB_ROW_ID` 作为聚簇索引。

因为聚簇索引的叶子节点直接存了整行记录（如 `id=1001` 对应的 `name`、`age`、`status`、`create_time` 全在同一条叶子记录里），所以按主键查询 `SELECT * FROM user WHERE id = 1001;` 走一次 B+Tree 定位就能直接把整行带回来。

### 二级索引与回表（Back to Table）

聚簇索引之外的所有索引（普通索引、联合索引、唯一索引）统称为**二级索引**。它们的叶子节点不存整行数据，只存 **“索引列值 + 主键值”**。

比如在 `orders` 表建了单列索引 `CREATE INDEX idx_order_user_id ON orders(user_id);`，再执行：

```sql
SELECT id, user_id, order_no, amount
FROM orders
WHERE user_id = 10086;
```

`idx_order_user_id` 的叶子节点里只有 `(user_id, id)`，没有 `order_no` 和 `amount`。InnoDB 必须走两趟索引树：

<NoteFlow :steps="[
  { title: '1. 查二级索引树', desc: '在 idx_order_user_id 中定位所有 user_id = 10086 的叶子记录，拿到对应的主键 id 列表。' },
  { title: '2. 回表查聚簇索引', desc: '拿着每一个主键 id，重新去 PRIMARY KEY 聚簇索引里定位整行，取出 order_no 和 amount。' }
]" />

第二步就叫**回表**。回表慢的根源不只是“多查了一棵树”，而是**随机 I/O 放大**：在二级索引里，`user_id = 10086` 的记录是紧挨着顺序存放的，但它们对应的主键 `id` 可能是散落在聚簇索引不同数据页里的（如 105、8821、40912）。如果只命中 10 行，回表微不足道；如果命中 10 万行，就需要做 10 万次离散的主键树查找与随机页读取，一旦 Buffer Pool 装不下，磁盘随机 I/O 会直接把接口拖垮（MySQL 虽有 MRR 多范围读优化可先对主键排序再批量回表，但根本开销依然存在）。

## 覆盖索引与减少回表的五种手段

如果一条查询需要的**所有列**都能在二级索引的叶子节点里直接拿到（记住二级索引叶子节点天然自带主键列），InnoDB 就完全不需要再去查聚簇索引，这就是**覆盖索引（Covering Index）**。

```sql
CREATE INDEX idx_order_user_status_no
ON orders(user_id, status, order_no);

SELECT user_id, status, order_no
FROM orders
WHERE user_id = 10086
  AND status = 1;
```

此时跑 `EXPLAIN`，在 `Extra` 列里能看到 **`Using index`**，这就是覆盖索引生效的明确信号。工程上减少回表通常靠五招组合：

### 1. 杜绝 `SELECT *`

只查业务真正要展示的列，查的列越少，命中覆盖索引的概率越大，网络传输和内存拷贝也越轻：

```sql
-- 差：必定回表，且传输大量无用列
SELECT * FROM orders WHERE user_id = 10086;

-- 好：只取列表展示所需的轻量字段
SELECT id, order_no, status
FROM orders
WHERE user_id = 10086;
```

### 2. 为高频核心查询设计覆盖联合索引

```sql
SELECT id, order_no, status
FROM orders
WHERE user_id = ?
ORDER BY create_time DESC
LIMIT 20;

-- 将展示列追加到索引末尾形成覆盖
CREATE INDEX idx_order_user_time_cover
ON orders(user_id, create_time, id, order_no, status);
```

注意克制：不要把十几个字段全塞进联合索引，只在高频、稳定、回表代价明显的核心查询上做覆盖。

### 3. 用延迟关联优化深分页

深分页 `LIMIT 100000, 20` 之所以慢，是因为如果直接 `SELECT *`，前 10 万条被丢弃的数据也全做了回表。改成**延迟关联**，先让子查询在覆盖索引里只拿 20 个 `id`，外层再回表 20 次：

```sql
-- 优化前：回表 100020 次，扔掉前 100000 行
SELECT *
FROM orders
WHERE user_id = 10086
ORDER BY create_time DESC
LIMIT 100000, 20;

-- 优化后：子查询纯走覆盖索引拿 20 个主键，最终仅回表 20 次
SELECT o.*
FROM orders o
JOIN (
  SELECT id
  FROM orders
  WHERE user_id = 10086
  ORDER BY create_time DESC
  LIMIT 100000, 20
) t ON o.id = t.id;
```

### 4. 控制主键长度

因为**所有二级索引的叶子节点都要存一份主键值**，如果主键选了 36 字节的 UUID 或长字符串，整张表的每一棵二级索引都会成倍膨胀，单页能存的索引项变少，B+Tree 树高增加，Buffer Pool 命中率下降。因此内部主键坚持用 8 字节 `BIGINT`（自增或雪花 ID），业务唯一编号另建唯一索引。

### 5. 避免给低选择性列单独建索引

像 `status TINYINT` 这种只有 0、1、2 三个枚举值的字段，单列索引过滤性极差，很容易命中全表三分之一以上的数据，优化器会认为回表成本高于全表扫描而直接放弃它。正确做法是把它放进联合索引里，让高选择性的 `user_id` 排在前面收敛数据：

```sql
CREATE INDEX idx_order_user_status_time
ON orders(user_id, status, create_time);
```

## 联合索引的有序性与范围截断

联合索引 `idx_user_status_time(user_id, status, create_time)` 在 B+Tree 叶子节点里的排序规则非常直观：**先按 `user_id` 排；`user_id` 相同再按 `status` 排；`status` 也相同再按 `create_time` 排**。

正因为这种分级字典序，才有了**最左前缀原则**：

- `WHERE user_id = ?`、`WHERE user_id = ? AND status = ?`、`WHERE user_id = ? AND status = ? ORDER BY create_time` 都能顺着前缀精准定位。
- 跳过最左列直接查 `WHERE status = ?` 或 `WHERE create_time > ?`，由于它们在整棵树里不是全局有序的，无法用 B+Tree 做二分定位。

同样由这种排序结构可以推导出**范围条件截断规律**：如果索引是 `(user_id, create_time, status)`，查询 `WHERE user_id = ? AND create_time > ? AND status = 1`，那么在 `user_id` 固定后，`create_time > ?` 命中的是一段连续区间，在这段区间里 `status` 的值是无序交替出现的，因此 `status` 无法继续用于 B+Tree 定位，只能在扫描过程中借助**索引条件下推（ICP, Index Condition Pushdown）**在引擎层顺带过滤掉不等于 `1` 的记录，再决定是否回表。

所以设计联合索引列顺序时，要综合考量等值条件、范围条件、排序字段、列选择性和查询频率。

## 用 `EXPLAIN` 核对底层执行效果

| 字段 | 重点看什么 |
| --- | --- |
| `type` | 访问级别：`const`、`ref`、`range` 明显优于 `ALL`（全表扫描） |
| `key` | 优化器最终实际使用的索引名 |
| `rows` | 预估需要扫描的行数 |
| `filtered` | 经过存储引擎返回后，在 Server 层再过滤留下的百分比 |
| `Extra` | 关键信号：`Using index`（覆盖索引）、`Using index condition`（索引条件下推 ICP）、`Using where`、`Using filesort`（额外排序）、`Using temporary`（临时表） |

看 `EXPLAIN` 不要只盯“有没有用到索引”，而要综合判断：扫了多少行、有没有回表、有没有触发额外排序或临时表。

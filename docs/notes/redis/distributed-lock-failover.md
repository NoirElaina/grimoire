---
title: Redis 分布式锁故障场景
sidebarTitle: 分布式锁故障
---

# Redis 分布式锁故障场景

大多数人写完下面这两段代码，就觉得分布式锁已经“万无一失”了：

```bash
SET lock:key randomValue NX PX 30000
```

```lua
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

这套组合确实解决了三个基础问题：单节点互斥、宕机后自动过期防死锁、以及释放时不误删别人的锁。但在真实生产集群里，它远远挡不住所有故障——一旦把视野拉到**主从复制、网络分区、进程 STW（Stop-The-World）**，就会发现 Redis 锁本质上是一把“尽最大努力的弱一致锁”。

## 主节点宕机：为什么异步复制会直接破坏互斥

在普通的主从（Master-Replica）或哨兵架构里，Redis 为了追求极致的写入延迟，主从复制默认是**异步**的：Master 收到 `SET NX PX` 后，写入内存、回包 `OK`，然后才在后台把这条命令通过复制积压缓冲区推给 Replica。

如果就在“回包成功”和“同步完成”之间的几毫秒内，Master 宕机了，就会出现经典的**双持锁事故**：

<NoteFlow :steps="[
  { title: 'Client A 在 Master 加锁成功', desc: 'Master 写入 lock:key 并立刻返回 OK，Client A 自信地进入临界区。' },
  { title: 'Master 尚未同步就宕机', tag: '异步复制窗口', desc: '这条 SET 命令还没来得及复制到 Replica，Master 进程崩溃或物理断电。' },
  { title: 'Replica 晋升为新 Master', desc: 'Sentinel 或 Cluster 故障转移触发，Replica 变成新 Master，但它的内存里根本没有 lock:key。' },
  { title: 'Client B 在新 Master 加锁成功', tag: '互斥性破坏', desc: 'Client B 请求同一把锁，顺利写入并返回 OK。此时 A 和 B 同时认为自己持有锁，并发修改同一份资源。' }
]" />

### 这件事有多严重？取决于锁保护的是什么

- **非核心场景（可接受）**：防重复刷新缓存、防重复触发普通异步任务、防重复跑幂等定时任务。偶尔漏进两个请求，最多多查一次库或多跑一遍幂等逻辑，不会造成资损。
- **核心一致性场景（绝不能单靠 Redis 锁）**：扣库存、扣余额、发放限量优惠券、支付回调入账、创建唯一订单。双持锁一旦发生，就是超卖、重复扣款或账目错乱。

### 换成 Redis Cluster 就安全了吗？

**不会自动变安全。** Redis Cluster 解决的是数据分片（16384 个 Hash Slot）和自动故障转移，它并没有把单 key 的写入变成 Raft/Paxos 那种多数派强一致提交。

每个 Slot 依然由一个 Master 和若干 Replica 组成，复制依然是异步的。主节点故障时，你仍然要面对同样的问题：锁有没有复制到从节点、failover 期间客户端重试会不会打到新主、业务能不能承受短时间双持锁。只要底层还是单 Master 写完即返回，它就不是强一致锁。

## 两个常见误区：Redlock 与看门狗

### Redlock 的思路与工程争议

为了对抗单点 Master 异步复制丢锁，Redis 官方文档提出了 **Redlock** 算法：

1. 准备 $N$ 个**完全相互独立**的 Redis Master（官方建议 $N=5$，之间不做主从复制）。
2. 客户端依次尝试用相同的 `key` 和 `randomValue` 向这 $N$ 个节点加锁，并给单次请求设置极短的连接/读取超时，防止被宕机节点拖死。
3. 计算整轮加锁总耗时 `elapsed`；只有当**至少半数以上节点（如 5 台里至少 3 台）加锁成功**，并且 `elapsed < 锁的有效期 TTL` 时，才算真正拿到锁，实际可用有效时间为 `TTL - elapsed - clock_drift`。
4. 释放锁时，无论之前哪些节点加锁成功，都向全部 $N$ 个节点发送 Lua 删除脚本。

Redlock 确实比单主从更能抵抗单点宕机，但它并不是银弹。分布式系统学者 Martin Kleppmann 曾专门撰文指出它的脆弱点，工程落地时必须评估以下风险：

- **时钟漂移（Clock Drift）**：Redlock 强依赖各节点的本地时钟单调且速度一致。一旦某台节点发生 NTP 时间跳跃（例如向前跳了几十秒），上面的锁会提前过期，别的客户端立刻就能凑够多数派抢到锁。
- **GC Pause 与网络分区**：客户端 A 拿到锁后发生长时间 Full GC（比如停顿了 35 秒），锁在停顿期间过期并被客户端 B 拿走；等 A 苏醒过来，它根本不知道自己停过，继续往数据库或存储系统写数据，直接覆盖 B 的修改。
- **部署前提苛刻**：要求 5 个真正独立的物理 Master，不仅成本高、延迟翻倍，而且与云厂商托管的主从/Cluster 实例并不兼容。

### Redisson 看门狗（Watchdog）能解决什么、不能解决什么

很多人容易把 Redisson 的看门狗和“锁强一致”混为一谈。把它们的职责切干净：

- **看门狗解决的是“租约过期问题”**：业务线程还活着但还没跑完，后台定时线程自动给锁续期，防止业务执行时间超过 TTL 导致锁提前释放。
- **看门狗解决不了“主从丢锁问题”**：如果 Master 宕机、锁根本没复制到新 Master，看门狗去续期时发现 key 已经没了，照样拦不住别人抢锁。

::: warning 核心结论
看门狗保证的是“活着的持有者不会因为跑太慢而丢锁”，而不是“Redis 节点挂了锁不丢”。它不是强一致保障。
:::

## 真正稳妥的六种工程兜底方案

既然 Redis 锁在极端故障下可能失效，核心业务就必须把最终正确性下沉到存储层或强一致协调层。

### 1. 数据库唯一约束兜底

如果业务目标是“同一个请求只创建一次”（例如防重复下单），最硬的护城河永远是数据库的唯一索引：

```sql
ALTER TABLE order_request
ADD UNIQUE KEY uk_request_id (request_id);
```

Redis 锁在前面把大部分并发冲突挡掉，就算极端情况下锁失效、两个请求同时穿透到数据库，唯一索引也会把第二个 `INSERT` 直接顶回去（抛 `DuplicateKeyException`）。

### 2. 独立幂等表

对于回调通知、异步消费、多步骤状态机等需要记录执行状态的业务，建一张独立的幂等表：

```sql
CREATE TABLE idempotency_record (
  id BIGINT PRIMARY KEY,
  biz_key VARCHAR(128) NOT NULL,
  biz_type VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL,
  result_json JSON,
  create_time DATETIME NOT NULL,
  update_time DATETIME NOT NULL,
  UNIQUE KEY uk_biz (biz_type, biz_key)
);
```

重复请求进来先查或先插幂等记录（利用 `(biz_type, biz_key)` 唯一约束占位）。即使 Redis 锁失效，同一个 `biz_key` 也绝不会重复写入核心业务结果。

### 3. 数据库条件更新（行锁原子防超扣）

库存和余额扣减，绝不能只靠“Redis 锁 + Java 先查再减”，必须把边界条件写进 `UPDATE` 的 `WHERE` 子句里，利用 InnoDB 的排他行锁（X 锁）做原子判断：

```sql
-- 库存扣减
UPDATE product_stock
SET stock = stock - #{count}
WHERE product_id = #{productId}
  AND stock >= #{count};

-- 余额扣减
UPDATE account
SET balance = balance - #{amount}
WHERE id = #{accountId}
  AND balance >= #{amount};
```

业务代码必须检查 SQL 返回的受影响行数：为 `1` 才继续，为 `0` 说明余额或库存不足，立刻回滚。

### 4. 乐观锁版本号

在并发冲突不算特别极端、但需要防止“读-改-写覆盖”的场景，用版本号做 CAS 更新：

```sql
UPDATE product
SET stock = stock - 1,
    version = version + 1
WHERE id = #{id}
  AND version = #{version}
  AND stock > 0;
```

### 5. 引入强一致协调系统（ZooKeeper / etcd / Consul）

如果业务本身就需要强一致的分布式协调（比如选主、配置变更锁、分布式调度器），可以考虑基于共识算法（ZAB / Raft）的系统：

- **ZooKeeper**：利用临时顺序节点（`EPHEMERAL_SEQUENTIAL`）+ Watch 监听前驱节点，客户端断连后 Session 超时自动删节点，写入经过 ZAB 多数派确认。
- **etcd / Consul**：基于 Raft 协议的强一致 KV + Lease 租约机制，节点宕机不会像 Redis 异步主从那样丢已提交的锁。

代价同样现实：运维复杂度更高、写入吞吐低于 Redis、网络延迟更大，而且研发团队必须深入理解 Session/Lease 过期和脑裂边界。

### 6. Fencing Token（栅栏令牌）

这是专门用来解决 **GC Pause / 网络延迟导致“过期锁持有者苏醒后继续写”** 的经典设计。

锁服务在每次成功授予锁时，顺带返回一个**全局单调递增的整型令牌（Fencing Token）**，比如 ZooKeeper 的 `zxid` 或 etcd 的 `revision`：

- Client A 拿锁，得到 `token = 10`；随后发生长时间 GC Pause，锁过期。
- Client B 拿锁，得到 `token = 11`，写入存储层，存储层记录当前最大 token 为 `11`。
- Client A 苏醒后带着旧的 `token = 10` 来写存储层，存储层直接校验并拒绝：

```sql
UPDATE resource
SET value = #{value},
    fencing_token = #{token}
WHERE id = #{id}
  AND fencing_token < #{token};
```

因为 `11 < 10` 不成立，A 的迟到写入被彻底拦下。把校验权交给最终的存储层，比单纯依赖客户端“自觉守规矩”安全得多。

## 选型边界与生产防御链路

把 Redis 锁放在正确的生态位上，很多争论就自然消失了：

| 维度 | 适合直接用 Redis 锁 | 不能单靠 Redis 锁（必须配底层兜底） |
| :--- | :--- | :--- |
| **典型场景** | 防缓存击穿、防低风险任务重复执行、集群定时任务抢占、保护非核心临界区、失败后可重试或对账的流程 | 扣钱、扣库存、唯一订单创建、支付回调幂等、不可补偿的外部调用（如发短信/打款） |
| **核心定位** | **优化并发入口**：把 99.99% 的冲突挡在内存层，保护数据库 | **最终正确性底线**：由数据库唯一约束、条件更新、幂等表或 Fencing Token 兜底 |

一套完整的核心业务写入链路，应该像下面这样层层设防：

<NoteFlow :steps="[
  { title: '1. 请求进入与幂等 Key 校验', desc: '先校验请求自带的幂等标识（如 requestId / 交易流水号），拦截明显的客户端重试。' },
  { title: '2. 尝试获取 Redis 分布式锁', desc: '挡住同一资源的瞬时并发洪峰，避免大量请求直接把数据库行锁打爆。' },
  { title: '3. 执行本地数据库事务', tag: '最终一致性底线', items: ['唯一约束 / 幂等表：挡住重复创建与重复消费', '条件更新 / 乐观锁 / Fencing Token：挡住超扣与过期写入', '业务落库并完整 COMMIT'] },
  { title: '4. 释放 Redis 分布式锁', desc: '事务彻底提交后，通过 Lua 校验归属并释放锁。' },
  { title: '5. 异步对账与补偿', desc: '对于跨系统调用或极端异常状态，通过定时对账任务和补偿机制兜底修复。' }
]" />

---
title: Redis 总览
sidebarTitle: 专题首页
---

# Redis 学习笔记

在真实后端架构里，Redis 扮演的是**高性能辅助层**（缓存、短状态、轻量协调），而不是最终的业务事实来源。这个专题不写成命令手册，而是从内存模型和底层数据结构讲起，串起缓存异常治理、与 MySQL 的一致性、分布式锁、主从故障容错、Redisson 原理以及 Spring Boot 接入，核心围绕三个工程问题展开：这个数据为什么进 Redis、并发下怎么不翻车、Redis 挂了系统怎么活。

## 知识脉络

<NoteTree :nodes="[
  {
    name: 'Redis 专题',
    children: [
      {
        name: '总览与底层模型',
        children: [
          { name: '缓存设计总览', note: '明确工程边界：Redis 能做什么、不能做什么，key/TTL/Cache Aside/限流/库存兜底' },
          { name: '入门与基础模型', note: '单线程事件循环、IO 多路复用、过期删除、RDB/AOF 持久化、淘汰策略与 Lettuce 连接模型' },
          { name: '数据结构实战', note: '8 类结构及底层编码（SDS/listpack/hashtable/skiplist/HyperLogLog/Stream）与业务选型' }
        ]
      },
      {
        name: '缓存治理',
        children: [
          { name: '缓存异常治理', note: '穿透、击穿、雪崩、大 key（UNLINK）、热点 key 与分级预热' },
          { name: '与 MySQL 的一致性', note: 'Cache Aside、afterCommit、延迟双删、Outbox 事务发件箱与 Binlog CDC' }
        ]
      },
      {
        name: '分布式锁与高可用',
        children: [
          { name: 'Redis 分布式锁', note: 'SET NX PX、唯一令牌、Lua 原子释放、Redisson 可重入与看门狗、外锁内事务' },
          { name: '分布式锁故障场景', note: '主从异步复制丢锁、Cluster 故障转移、Redlock 争议、Fencing Token 与 DB 约束兜底' },
          { name: 'Redisson 工程实践', note: 'RLock、公平锁、读写锁、Pub/Sub 订阅唤醒、看门狗边界与和 RedisTemplate 的分工' }
        ]
      },
      {
        name: 'Spring Boot 接入',
        children: [
          { name: 'RedisTemplate JSON 序列化', note: 'key/value 序列化配置、LinkedHashMap 排坑、Spring Data Redis 3.x → 4.x 迁移' }
        ]
      }
    ]
  }
]" />

## 篇目导读

| 分类 | 篇目 | 核心内容 |
| :--- | :--- | :--- |
| 总览与基础 | [Redis 缓存设计总览](/notes/redis/cache-design) | 先立工程边界：key 规范、TTL 抖动、Cache Aside、限流、排行榜与库存兜底 |
| 总览与基础 | [Redis 入门与基础模型](/notes/redis/redis-basics) | 内存模型、过期清理、RDB/AOF 持久化、淘汰策略、Lettuce 连接池 |
| 总览与基础 | [Redis 数据结构实战](/notes/redis/data-structures) | String、Hash、List、Set、ZSet、Bitmap、HyperLogLog、Stream 底层编码与选型 |
| 缓存治理 | [Redis 缓存异常治理](/notes/redis/cache-problems) | 穿透、击穿、雪崩、大 key、热点 key 与降级预热方案 |
| 缓存治理 | [Redis 与 MySQL 缓存一致性](/notes/redis/cache-consistency) | 写库后删缓存、`afterCommit`、Outbox 重试、延迟双删与 CDC |
| 分布式锁 | [Redis 分布式锁](/notes/redis/distributed-lock) | `SET NX PX`、Lua 解锁、Redisson 可重入与看门狗、外锁内事务、SQL 兜底 |
| 分布式锁 | [Redis 分布式锁故障场景](/notes/redis/distributed-lock-failover) | 主从切换丢锁、Redlock、Fencing Token、唯一索引与幂等表兜底 |
| 分布式锁 | [Redisson 使用笔记](/notes/redis/redisson) | `RLock`、公平锁、读写锁、看门狗触发条件与工程常见坑 |
| 接入配置 | [RedisTemplate JSON 序列化配置](/notes/redis/redis-template-json) | `StringRedisSerializer` + `GenericJacksonJsonRedisSerializer`、Spring Data Redis 4 迁移 |

## 推荐阅读顺序

1. 先读 [缓存设计总览](/notes/redis/cache-design) 和 [入门与基础模型](/notes/redis/redis-basics)，把定位边界、单线程阻塞风险、TTL、持久化与淘汰策略摸清。
2. 再看 [数据结构实战](/notes/redis/data-structures)，把 8 类结构对应的底层编码和真实业务场景挂上钩。
3. 线上事故大多出在缓存层，接着重点读 [缓存异常治理](/notes/redis/cache-problems) 和 [缓存一致性](/notes/redis/cache-consistency)。
4. 分布式锁按 [分布式锁](/notes/redis/distributed-lock) → [故障场景](/notes/redis/distributed-lock-failover) → [Redisson](/notes/redis/redisson) 三篇连读。
5. 最后看 [RedisTemplate JSON 序列化配置](/notes/redis/redis-template-json)，补齐 Spring Boot 工程接入细节。

## 先把使用边界划清

| 业务场景 | 适不适合放 Redis | 必须守住的底线 |
| :--- | :--- | :--- |
| 商品详情、用户资料、基础配置缓存 | 适合 | MySQL 仍是最终事实来源 |
| 登录态、验证码、幂等 token | 适合 | 必须明确 TTL、吊销与续期规则 |
| 计数器、接口限流 | 适合 | 窗口边界、过期时间与自增必须用原生命令或 Lua 保证原子性 |
| 实时排行榜 | 非常适合 | `ZSet` 天然按 score 排序，注意日榜/周榜分 key 与归档 |
| 分布式锁 | 可用但要克制 | 必须有过期、唯一值、Lua 校验释放，且不能替代数据库约束 |
| 可靠消息队列 | 不优先 | 死信、重试、堆积治理和复杂路由优先用 RabbitMQ / Kafka / RocketMQ |
| 核心库存与余额最终扣减 | 绝不能只靠 Redis | MySQL 条件更新、MQ 削峰与定时对账必须兜底 |

## 进项目前先统一的六条约定

- **key 命名收口**：统一 `系统:模块:对象:标识`，集中放在 `RedisKeys` 工具类里，不要让业务代码到处拼接硬编码字符串。
- **TTL 规则明确**：所有缓存和临时状态都必须明确过期策略，热点 key 要加随机抖动或采用逻辑过期。
- **序列化统一**：全项目不要混用 JDK 原生序列化、JSON 字符串和 Hash 对象，避免互相覆盖或反序列化炸裂。
- **一致性基线**：写数据库成功后在事务 `afterCommit` 删缓存；核心敏感业务上 Outbox 异步重试或 Binlog CDC。
- **故障降级**：提前约定 Redis 整体不可用时，哪些核心接口限流回源 DB、哪些非核心模块直接降级返回空或兜底数据。
- **观测指标**：缓存命中率、P99 耗时、慢命令（`SLOWLOG`）、大 key、热点 key、连接数都要能看得到。

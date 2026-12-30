---
title: Redis 数据结构实战
sidebarTitle: 数据结构
---

# Redis 数据结构实战：八类结构、底层编码与业务选型

Redis 不是只有 `String`。数据结构选对了，几条原生命令就能把业务需求干得极漂亮；选错了，后面全是大 key、慢命令和一致性坑。

## 1. 八类数据结构全景与底层编码

面试或架构评审聊到 Redis 数据结构，不要只背名字，把**逻辑类型 → 底层物理编码 → 真实业务场景**串起来讲才扎实：

| 数据结构 | 一句话定位 | 底层核心编码（Redis 7.x） | 常见命令 | 典型业务 |
| :--- | :--- | :--- | :--- | :--- |
| **`String`** | 单 key 对应字符串、整数或二进制字节 | `int`（8 字节整型）、`embstr`（≤44 字节短串，头与数据连续分配）、`raw`（SDS 动态字符串） | `GET`、`SET`、`INCR`、`MGET` | 商品 JSON 缓存、验证码、计数器、简单锁 |
| **`Hash`** | 单 key 挂多个 field/value 字段表 | 小量紧凑存储用 `listpack`，超过阈值转为 `hashtable`（渐进式 rehash） | `HSET`、`HGET`、`HINCRBY`、`HGETALL` | 用户对象字段、购物车、配置项 |
| **`List`** | 按插入顺序排列的双端链表 | `quicklist`（以 `listpack` 为节点的双向链表，兼顾内存紧凑与头尾 $O(1)$ 操作） | `LPUSH`、`RPUSH`、`LPOP`、`LTRIM`、`LRANGE` | 最近浏览记录、最近搜索、轻量队列 |
| **`Set`** | 无序不重复集合 | 全整型小集合用 `intset`，否则转为 `hashtable` / `listpack` | `SADD`、`SISMEMBER`、`SINTER`、`SCARD` | 收藏去重、标签集合、共同关注、黑白名单 |
| **`ZSet`** | 按 `score` 排序的唯一成员集合 | 小集合用 `listpack`，大集合用 **`skiplist`（跳表）+ `hashtable`** 双结构（查分 $O(1)$，范围排序 $O(\log N)$） | `ZADD`、`ZINCRBY`、`ZREVRANGE`、`ZRANGEBYSCORE` | 实时排行榜、滑动窗口限流、轻量延迟任务 |
| **`Bitmap`** | 按位（bit）存储海量布尔标记 | 底层本质是 `String`（SDS 字节数组），按偏移量直接位运算 | `SETBIT`、`GETBIT`、`BITCOUNT` | 每日签到、DAU 活跃标记、功能开关 |
| **`HyperLogLog`** | 极小固定内存（约 12 KB）做基数估算 | 基于伯努利试验与调和平均的 16384 个桶（稀疏/稠密矩阵） | `PFADD`、`PFCOUNT`、`PFMERGE` | 首页/活动/商品详情 UV 粗略统计 |
| **`Stream`** | 支持消费组与 ACK 的追加式日志流 | `radix tree`（基数树）+ `listpack`，配合 PEL（Pending Entries List）追踪未确认消息 | `XADD`、`XREADGROUP`、`XACK`、`XPENDING` | 轻量级事件流、简单异步解耦 |

### 选型边界速查

| 数据结构 | 适合 | 不适合 |
| :--- | :--- | :--- |
| `String` | 整体读写的 JSON 缓存、验证码、计数器、锁 | 几 MB 大对象、高频只改其中一两个字段的宽对象 |
| `Hash` | 局部字段独立更新的对象、购物车、配置项 | 字段无限增长的超大 Hash |
| `List` | 最近 N 条记录、固定长度时间流 | 高可靠订单消息、复杂重试与死信治理 |
| `Set` | 去重、标签、交并差集运算 | 需要按权重/时间排序展示 |
| `ZSet` | 排行榜、时间线、滑动窗口 | score 语义频繁变动或不稳定的场景 |
| `Bitmap` | 签到、日活、海量布尔位图 | 存复杂对象、offset 稀疏且极大（可能撑爆整块连续内存） |
| `HyperLogLog` | 亿级 UV 近似统计 | 财务、库存、精准人数、需要把具体成员列出来 |
| `Stream` | 轻量消息流、需要消费组和确认机制 | 复杂路由、完善死信与海量堆积治理（仍优先 MQ） |

## 2. 逐类实战用法与避坑细节

### String：整体缓存与原子计数
最常见是缓存序列化后的 JSON（`StringRedisTemplate` + `ObjectMapper`）：

```bash
SET mall:product:detail:20001 "{\"id\":20001,\"name\":\"phone\"}" EX 600
GET mall:product:detail:20001
```

```java
public void cacheProduct(ProductDetailVO detail) throws JsonProcessingException {
    String key = RedisKeys.productDetail(detail.id());
    String value = objectMapper.writeValueAsString(detail);
    stringRedisTemplate.opsForValue().set(key, value, Duration.ofMinutes(10));
}
```

做计数器时，直接先后调 `INCR` 和 `EXPIRE` 有风险——如果第一步成功、第二步进程挂了，这个 key 会变成永不过期的僵尸 key。要求严格原子性时用 Lua 脚本打包：

```lua
local current = redis.call("incr", KEYS[1])
if current == 1 then
    redis.call("expire", KEYS[1], ARGV[1])
end
return current
```

### Hash：对象局部字段与购物车
适合把一个对象的多个属性拆开读写，不用每次改一个字段就把整个大 JSON 序列化重写一遍：

```bash
HSET mall:user:profile:10001 nickname alice avatar /a.png level 3
HGET mall:user:profile:10001 nickname
HGETALL mall:user:profile:10001
EXPIRE mall:user:profile:10001 600

# 购物车：field 为 skuId，直接累加数量或存明细
HSET mall:cart:10001 20001 "{\"skuId\":20001,\"count\":2}"
HINCRBY mall:cart:10001 20001 1
EXPIRE mall:cart:10001 604800
```

```java
public void putCartItem(Long userId, Long skuId, CartItemVO item) {
    String key = RedisKeys.cart(userId);
    redisTemplate.opsForHash().put(key, skuId.toString(), item);
    redisTemplate.expire(key, Duration.ofDays(7));
}
```

避坑：大 Hash 严禁无脑 `HGETALL`（会堵死单线程），字段过多时按用户/店铺/分页拆 key，查询改用 `HSCAN`；另外老版本 Redis 不支持单 field 独立过期（Redis 7.4+ 才引入 `HEXPIRE`）。

### List：最近浏览与定长队列
写完立刻配合 `LTRIM` 裁剪长度，防止列表无限膨胀成大 key：

```bash
LPUSH mall:user:recent-view:10001 20001
LTRIM mall:user:recent-view:10001 0 99     # 永远只保留最近 100 条
LRANGE mall:user:recent-view:10001 0 20
```

不要为了省一个组件把 Redis List 当成订单消息队列——它没有消费确认（`LPOP` 出来消费者宕机消息就彻底丢了），也没有死信队列、重试策略和多消费组路由，可靠消息一律优先 RabbitMQ / Kafka / RocketMQ。

### Set：去重、收藏与共同关注

```bash
SADD mall:user:favorites:10001 20001
SISMEMBER mall:user:favorites:10001 20001
SREM mall:user:favorites:10001 20001
SCARD mall:user:favorites:10001

# 共同关注 / 共同标签（大集合慎用线上 SINTER，可用 SINTERSTORE 或离线算）
SINTER mall:user:follow:10001 mall:user:follow:10002
```

大 Set 同样禁止一次性 `SMEMBERS`，需要遍历请用 `SSCAN`；如果业务后来要求“按收藏时间倒序展示”，直接换 `ZSet`（时间戳做 score），别拿 `Set` 硬凑。

### ZSet：排行榜与轻量延迟任务
底层同时维护一张哈希表（`member → score`，$O(1)$ 查分）和一张跳表（按 `score` 排序，$O(\log N)$ 做区间查询与排名）：

```bash
# 热门商品日榜
ZINCRBY mall:rank:product-hot:20260607 1 20001
ZREVRANGE mall:rank:product-hot:20260607 0 9 WITHSCORES
EXPIRE mall:rank:product-hot:20260607 259200

# 轻量延迟任务（score 存到期时间戳毫秒值）
ZADD mall:delay:order-timeout 1780848000000 order-10001
ZRANGEBYSCORE mall:delay:order-timeout 0 1780848000000 LIMIT 0 100
ZREM mall:delay:order-timeout order-10001
```

如果项目里已经有 RabbitMQ 延迟队列或死信队列，订单超时关单仍优先走 MQ（可观测性、重试与死信治理更完整）。设计榜单时要想清五件事：score 语义是否稳定、member 是否唯一、日/周/总榜如何分 key、榜单详情如何批量回源、过期与归档策略是什么。

### Bitmap：签到与活跃位图

```bash
SETBIT mall:signin:10001:202606 6 1   # offset 从 0 开始，6 表示 6 月第 7 天已签到
GETBIT mall:signin:10001:202606 6
BITCOUNT mall:signin:10001:202606     # 统计当月累计签到天数
```

极省内存（1 亿用户一天的活跃位图仅约 12 MB）。但要注意 `offset` 不要用毫无规律的超大随机数字（比如直接把雪花算法 64 位 ID 当 offset 会瞬间把单个 String 撑到数百 MB）。

### HyperLogLog：固定 12 KB 估算亿级 UV

```bash
PFADD mall:uv:home:20260607 user-10001
PFADD mall:uv:home:20260607 user-10002
PFCOUNT mall:uv:home:20260607
```

无论塞进一万还是十亿个独立用户，单个 HyperLogLog 最多只占约 12 KB 内存，标准误差约 0.81%。只用于首页/活动/商品详情这类近似 UV 统计，绝不用于财务、库存、精确人数或需要列出明细的场景。

### Stream：轻量消息流与消费组

```bash
XADD mall:stream:order-created * orderId 10001 userId 20001
XGROUP CREATE mall:stream:order-created order-service 0 MKSTREAM
XREADGROUP GROUP order-service consumer-1 COUNT 10 STREAMS mall:stream:order-created >
XACK mall:stream:order-created order-service 1780848000000-0
```

相比 List，Stream 支持持久化消息 ID、多消费组、消费确认（`XACK`）和未确认消息列表（`XPENDING`）。但面对复杂交换机路由、死信治理和海量消息堆积，依然推荐专业 MQ。

## 3. Java 工程封装示范

不要把 `stringRedisTemplate` 命令散落在各个 Service 里，按业务对象抽一层缓存组件，把 key 生成、TTL、序列化、空值标记和反序列化容错全收口到一处：

```java
@Component
public class ProductCache {

    private final StringRedisTemplate stringRedisTemplate;
    private final ObjectMapper objectMapper;

    public ProductCache(StringRedisTemplate stringRedisTemplate, ObjectMapper objectMapper) {
        this.stringRedisTemplate = stringRedisTemplate;
        this.objectMapper = objectMapper;
    }

    public Optional<ProductDetailVO> getDetail(Long productId) throws JsonProcessingException {
        String value = stringRedisTemplate.opsForValue().get(RedisKeys.productDetail(productId));
        if (!StringUtils.hasText(value)) {
            return Optional.empty();
        }
        return Optional.of(objectMapper.readValue(value, ProductDetailVO.class));
    }

    public void putDetail(ProductDetailVO detail, Duration ttl) throws JsonProcessingException {
        stringRedisTemplate.opsForValue().set(
            RedisKeys.productDetail(detail.id()),
            objectMapper.writeValueAsString(detail),
            ttl
        );
    }
}
```

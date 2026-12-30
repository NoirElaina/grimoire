---
title: Redis 缓存异常治理
sidebarTitle: 缓存异常治理
---

# Redis 缓存异常治理：穿透、击穿、雪崩、大 Key 与热点 Key

缓存层在平时风平浪静，一旦出事往往直接把数据库拖垮。理解缓存异常不能停留在背三个名词的定义，必须落到接口代码、TTL 策略、限流降级和运维观测里。

| 异常类型 | 触发表现 | 核心风险 |
| :--- | :--- | :--- |
| **缓存穿透** | Redis 里没有，MySQL 里也没有 | 大量不存在的 ID 绕过缓存反复直打数据库 |
| **缓存击穿** | 单个极热点 key 过期失效 | 同一毫秒内海量并发同时回源查同一条 DB 记录 |
| **缓存雪崩** | 大批 key 同时失效，或 Redis 整体宕机不可用 | 全部读流量瞬间涌向数据库，引发级联雪崩 |
| **大 Key** | 单个 key 对应的 value 体积过大或元素过多 | 网卡打满、序列化慢、同步 `DEL` 阻塞单线程 |
| **热点 Key** | 某个单 key 承受超高 QPS | Redis Cluster 下打爆单个分片节点 |

## 1. 缓存穿透：挡住根本不存在的数据

常见诱因包括恶意脚本扫不存在的 ID、前端传了非法负数/空参数没校验、或者记录被物理删除后缓存没有空值保护。治理按**三道防线**从外往里挡：

1. **第一道：入口参数校验**（成本最低，直接把 `id == null || id <= 0` 等明显非法请求挡在门外）：
   ```java
   public ProductDetailVO getProductDetail(Long productId) {
       if (productId == null || productId <= 0) {
           throw new BizException(ErrorCode.INVALID_PARAM);
       }
       return productCacheLoader.get(productId);
   }
   ```
2. **第二道：空值缓存（短 TTL + 明确哨兵标记）**：数据库查不到时，也在 Redis 写一个短寿命标记（如 `"__NULL__"`），避免同一个不存在的 ID 反复穿透：
   ```java
   private static final String NULL_VALUE = "__NULL__";

   public ProductDetailVO getProductDetail(Long productId) throws JsonProcessingException {
       String key = RedisKeys.productDetail(productId);
       String cached = stringRedisTemplate.opsForValue().get(key);

       if (NULL_VALUE.equals(cached)) {
           return null;
       }
       if (StringUtils.hasText(cached)) {
           return objectMapper.readValue(cached, ProductDetailVO.class);
       }

       ProductDO product = productMapper.selectById(productId);
       if (product == null) {
           stringRedisTemplate.opsForValue().set(key, NULL_VALUE, Duration.ofMinutes(1));
           return null;
       }

       ProductDetailVO detail = productConverter.toDetail(product);
       stringRedisTemplate.opsForValue().set(key, objectMapper.writeValueAsString(detail), randomTtl());
       return detail;
   }
   ```
   注意空值缓存的 TTL 必须短（30 秒~1 分钟），防止该 ID 稍后真的被新建出来却一直被拦截；同时不要把真实空对象和空值标记混为一谈，数据新增/删除时也要顺手清理对应 key。
3. **第三道：布隆过滤器（Bloom Filter）**：底层由一个长位数组和 $k$ 个哈希函数组成，适合在最外层挡住海量随机扫 ID 的恶意攻击（如 RedisBloom 或 Redisson `RBloomFilter`）。必须清楚它的数学边界：**它判断“不存在”时 100% 绝对不存在，但判断“存在”时有一定误判率**；而且标准布隆过滤器删除元素很麻烦（通常需要定时重建或用 Counting Bloom Filter），所以后面依然需要空值缓存兜底。

## 2. 缓存击穿：保住热点 Key 过期那一秒

假设商品 `20001` 是全站爆款，key 在 `12:00:00` 过期，`12:00:01` 涌进来 500 个请求，全部未命中、全部直冲 MySQL，瞬间把数据库连接池打满。针对不同业务对实时性的要求，有两套主流解法：

### 方案一：互斥回源（强一致优先，允许短暂等待）
只放行**拿到重建锁的那 1 个线程**去查 DB 并刷新缓存，其余线程短暂休眠后重查缓存：

```java
public ProductDetailVO getWithMutex(Long productId) throws Exception {
    String key = RedisKeys.productDetail(productId);
    ProductDetailVO cached = getCache(key);
    if (cached != null) {
        return cached;
    }

    String lockKey = key + ":rebuild-lock";
    String lockValue = UUID.randomUUID().toString();
    Boolean locked = stringRedisTemplate.opsForValue()
        .setIfAbsent(lockKey, lockValue, Duration.ofSeconds(5));

    if (Boolean.TRUE.equals(locked)) {
        try {
            // 拿到锁后建议再 double-check 一次缓存，避免前一个线程刚回填完自己又重复查库
            return loadFromDbAndRefresh(productId);
        } finally {
            releaseLock(lockKey, lockValue);
        }
    }

    Thread.sleep(50);
    ProductDetailVO retryCached = getCache(key);
    if (retryCached != null) {
        return retryCached;
    }
    return loadFromDbWithoutRefresh(productId);
}
```

释放锁必须用 Lua 脚本原子校验 value，防止锁超时后误删别人持有的锁（生产环境可直接用 Redisson `RLock`）：

```lua
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
```

### 方案二：逻辑过期（高吞吐优先，允许短暂返回旧值）
Redis key 本身不设物理过期（或设很长 TTL），而是在 JSON value 里显式包一层 `expireAt` 逻辑过期时间戳：

```json
{
  "expireAt": "2026-06-07T12:00:00",
  "data": {
    "id": 20001,
    "name": "phone"
  }
}
```

<NoteFlow :steps="[
  { title: '查询 Redis', desc: '若根本不存在（未预热），走常规回源查 DB 并写入缓存。' },
  { title: '校验逻辑时间 expireAt', desc: '未过期则直接返回 data，零锁竞争。' },
  { title: '已逻辑过期：尝试抢占重建锁', desc: '拿到锁后开启异步线程查 DB 刷新缓存并释放锁；当前请求不阻塞，先直接返回旧 data。' },
  { title: '未拿到重建锁', desc: '说明已有其他线程正在异步刷新，直接返回旧 data 即可。' }
]" />

逻辑过期非常适合首页配置、热门商品详情、热榜摘要；但**不适合强实时、绝不允许返回哪怕一秒旧数据的接口**。

## 3. 缓存雪崩：两类场景分别治

### 场景 A：大批 Key 在同一时刻集体过期
常见原因是批量预热脚本全写了固定 10 分钟 TTL，或者零点定时任务统一生成了一批同寿命的 key。核心解法是 **TTL 随机抖动 + 分批预热 + 热点逻辑过期**：

```java
private Duration randomTtl() {
    return Duration.ofMinutes(10)
        .plusSeconds(ThreadLocalRandom.current().nextInt(30, 300));
}
```

### 场景 B：Redis 集群整体不可用
Redis 挂掉时，千万别让所有请求无脑穿透打死 MySQL，必须分层降级：

| 层次 | 关键动作 |
| :--- | :--- |
| 应用层 | 给 Redis 客户端设置严格调用超时（如 1~2 秒）与熔断，绝不让工作线程无限挂起 |
| 接口层 | 核心读接口限流后查 DB；非核心推荐/排行榜直接降级返回空或静态兜底；登录验证码直接报错或切备用通道 |
| 缓存层 | 极热点基础配置加一层短 TTL 本地缓存（如 Caffeine）兜底 |
| 数据库层 | 严格限制回源并发数，保住 MySQL 连接池不崩 |
| 运维层 | 主从 + 哨兵或 Redis Cluster 高可用部署，配齐监控告警 |

## 4. 大 Key 与热点 Key 治理

### 大 Key（Value 体积过大或元素过多）
典型例子：单个 `String` 存了几 MB JSON、一个 `Hash` 塞了几十万字段、一个 `Set`/`ZSet` 长期只增不减。它会拖慢网络传输、序列化、主从同步与集群槽位迁移，直接 `DEL` 还会在主线程原地释放大块内存导致明显停顿。

治理手段：按日期/店铺/分页维度**拆 key**；队列类结构强制 `LTRIM` 控长；大集合遍历改用 `HSCAN`/`SSCAN`/`ZSCAN` 分页；定期用 `redis-cli --bigkeys` 或 `MEMORY USAGE` 巡检；删除大 key 一律用异步命令 **`UNLINK`**（把实际内存释放丢给后台 `lazyfree` 线程）。

### 热点 Key（单个 Key 承受超高 QPS）
常见于秒杀商品详情、首页全局配置、爆款库存、热榜 TopN。哪怕 Redis 集群有几十个分片，单个 key 永远只落在一个 slot 上，极易把单节点网卡打满。

| 方案 | 适用场景 | 注意点 |
| :--- | :--- | :--- |
| 本地缓存（Caffeine） | 读多写少、允许短时间不一致 | TTL 要短，更新时配合 MQ/PubSub 失效，接受多实例短暂差异 |
| 逻辑过期 | 热点详情页 | 防止过期瞬间击穿 |
| Key 分片（加随机后缀副本） | 单 key 读或计数压力打爆单节点 | 写时需同步多份或汇总，增加维护复杂度 |
| 入口限流 + 活动前预热 | 突发秒杀流量 | 保护下游不崩溃 |

## 5. 缓存预热的正确边界

预热不是把整张表全灌进 Redis，只预热**首页配置、大促活动商品、热门榜单、秒杀库存**，不要预热冷门数据、大对象或没有过期策略的 key。标准步骤是：查出目标 ID 列表 → 分批查 MySQL → 写入 Redis（带随机 TTL 抖动）→ 记录预热成功数与失败项以便补刷。

## 6. 商品详情接口完整防御链路

把穿透、击穿、雪崩的防护串到同一个读接口里，完整执行路径如下：

<NoteFlow :steps="[
  { title: '入口参数校验', desc: '拦截非法 ID（null / ≤ 0），直接返回参数错误。' },
  { title: '查询 Redis', desc: '命中空值标记 __NULL__ 直接返回不存在；命中正常缓存反序列化返回。' },
  { title: '缓存未命中：抢占互斥重建锁', desc: '用 SET NX PX（或 Redisson RLock）保证同时间只有一个线程回源。' },
  { title: '持锁线程回源与回填', desc: '查 MySQL：不存在写短 TTL 空值标记；存在则写正常缓存并加随机 TTL 抖动，finally 中 Lua 安全释放锁。' },
  { title: '未获锁线程等待重试', desc: '短暂 sleep（如 50ms）后重查 Redis，命中即返回，避免并发穿透数据库。' }
]" />

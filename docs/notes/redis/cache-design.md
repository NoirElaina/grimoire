---
title: Redis 基础使用与缓存设计
sidebarTitle: 缓存设计总览
---

# Redis 基础使用与缓存设计

用好 Redis 最关键的不是记住两百条命令，而是先回答五个架构问题：**哪些数据该进 Redis、key 怎么起名、TTL 怎么定、数据库和缓存怎么同步、高并发下怎么防打垮。**

## 1. 什么该放 Redis，什么不该放

一句话划清职责：**Redis 扛热点读和短生命周期状态，MySQL 扛最终业务事实。**

| 业务特征 | 建议 | 原因 |
| :--- | :--- | :--- |
| 高频读、低频写（商品详情、用户资料） | 适合缓存 | 命中率高，能挡掉绝大部分 DB 读压力 |
| 允许秒级短暂不一致 | 适合缓存 | 缓存与 DB 之间天然存在同步窗口 |
| 短生命周期状态（验证码、登录态、限流窗口） | 适合 Redis | TTL 自动清理，读写延迟亚毫秒级 |
| 实时排序 TopN（热销榜、积分榜） | 适合 `ZSet` | 跳表结构天然维持有序 |
| 强一致余额、库存最终扣减 | 绝不只靠 Redis | Redis 持久化与主从复制均可能丢最后一段数据 |
| 可靠消息、死信、重试、堆积治理 | 优先 MQ | RabbitMQ / Kafka / RocketMQ 的投递语义和运维治理更成熟 |
| 大对象、长文本、文件内容 | 不适合 | 占用宝贵内存，序列化、网络传输和删除都会阻塞单线程 |
| 把整张业务表做全量镜像 | 不适合 | 成本高、同步链路复杂，违背缓存只存热数据的原则 |

## 2. 八类数据结构怎么快速选型

| 数据结构 | 典型用途 | 使用注意点 |
| :--- | :--- | :--- |
| `String` | JSON 缓存、计数器、验证码、简单锁值 | 最通用，但单个 value 不要塞几 MB 大对象 |
| `Hash` | 用户对象字段、配置项、购物车 | 适合按字段局部读写，但不能给单个 field 随手设常规 TTL（Redis 7.4+ 才支持 `HEXPIRE`） |
| `List` | 最近浏览记录、简单队列 | 缺少完善的 ACK/死信机制，可靠消费不如 MQ |
| `Set` | 收藏去重、标签集合、共同关注 | 无序去重，大集合别直接 `SMEMBERS` |
| `ZSet` | 排行榜、延迟任务、滑动窗口限流 | `score` 语义要稳定，大榜单注意定期裁剪归档 |
| `Bitmap` | 每日签到、活跃标记 | 极致省内存，仅适合布尔状态 |
| `HyperLogLog` | 首页/活动 UV 粗略统计 | 标准误差约 0.81%，绝不能用于财务或精准计数 |
| `Stream` | 轻量消息流与消费组 | 具备消费组和 `XACK`，但复杂业务路由仍优先 MQ |

选型遵循四条底线：能用简单结构就别套复杂结构；value 越大阻塞和主从同步风险越高；多步原子操作优先原生命令或 Lua；需要可靠消息流转就老老实实用 MQ。

## 3. Key 命名规范与 Hash Tag

统一格式：`业务系统:模块:对象:标识`。例如：

```text
mall:user:profile:10001
mall:order:detail:202406010001
mall:auth:refresh-token:device-001
mall:rate-limit:login:13800138000
mall:rank:product-hot:20240601
```

如果是多租户系统，并且在 **Redis Cluster** 下确实需要对同一租户的多个 key 执行 Lua 脚本或 `MGET` 原子操作，可以使用 `{}` **Hash Tag**：

```text
mall:{tenant_001}:user:profile:10001
```

Redis Cluster 计算 16384 个哈希槽（slot）时，只对 `{}` 里的 `tenant_001` 做 CRC16 取模，保证同租户的 key 落到同一个槽位和节点。注意不要滥用 Hash Tag，否则容易造成数据倾斜把单个分片打爆。

在 Java 代码里，key 一定要收口到专用常量类，禁止散落在各个 Service 里手拼字符串：

```java
public final class RedisKeys {

    private static final String APP = "mall";

    private RedisKeys() {
    }

    public static String userProfile(Long userId) {
        return APP + ":user:profile:" + userId;
    }

    public static String loginLimit(String mobile) {
        return APP + ":rate-limit:login:" + mobile;
    }
}
```

起名后顺手核对五点：是否带业务前缀、是否区分环境/租户、对象和 ID 是否清晰、能否一眼看出用途、是否避免把不可控的用户输入原样拼成长 key。

## 4. TTL 设计：过期时间是业务参数，不是拍脑袋填的数字

| 数据类型 | 常见 TTL 建议 |
| :--- | :--- |
| 短信/图形验证码 | 3～5 分钟 |
| 登录失败计数 | 5～30 分钟 |
| 用户基础资料缓存 | 5～30 分钟 |
| 商品详情缓存 | 5～60 分钟 |
| 防穿透空值缓存 | 30 秒～5 分钟 |
| 排行榜日榜 | 当天结束后再多保留 1～3 天供查询与归档 |
| 分布式锁 | 按业务耗时设置，**必须有过期时间**防死锁 |

批量预热或高频写入的缓存，一定要给 TTL 加随机抖动（Jitter），防止大批 key 在同一秒集体过期引发雪崩：

```java
Duration ttl = Duration.ofMinutes(10)
    .plusSeconds(ThreadLocalRandom.current().nextInt(30, 180));
redisTemplate.opsForValue().set(key, value, ttl);
```

什么 key 能不过期？只有极少数基础字典配置可以长期驻留且必须配主动刷新机制；热点业务数据不建议永不过期；临时状态、锁、幂等 key、验证码**绝不允许无 TTL**。

## 5. Cache Aside（旁路缓存）读写模式

Cache Aside 是后端最主流的缓存模式，由应用程序自己协调 Redis 和 MySQL。

### 读与写两条标准路径

<NoteFlow :steps="[
  {
    title: '读路径（Read-Through by App）',
    tag: '先查缓存',
    items: [
      '先查 Redis，命中则直接反序列化返回',
      '未命中则回源查询 MySQL',
      'MySQL 查到数据：回填 Redis 并设置带随机抖动的 TTL',
      'MySQL 未查到数据：写入明确的空值标记（短 TTL）防止缓存穿透'
    ]
  },
  {
    title: '写路径（Write-DB then Evict）',
    tag: '先写库再删缓存',
    items: [
      '开启数据库事务更新 MySQL',
      '等待数据库事务 COMMIT 成功（TransactionSynchronization.afterCommit）',
      '删除 Redis 对应 key，不直接覆盖写入新值',
      '下一次读请求自然回源 MySQL 并回填最新缓存'
    ]
  }
]" />

为什么写数据时宁愿**删缓存**而不是**更新缓存**？因为：第一，缓存对象往往聚合了多张表字段，局部更新容易漏字段；第二，两个并发写请求 A（旧）和 B（新）同时改库再写缓存，网络乱序极易导致 A 的旧值把 B 的新值覆盖掉；第三，很多冷数据改完之后根本没人马上读，直接删掉按需懒加载更省资源。

### 读缓存与事务提交后删缓存代码示例

::: code-group
```java [读取与回填（StringRedisTemplate）]
public UserProfileVO getUserProfile(Long userId) {
    String key = RedisKeys.userProfile(userId);

    String cached = stringRedisTemplate.opsForValue().get(key);
    if ("__NULL__".equals(cached)) {
        throw new BizException(ErrorCode.USER_NOT_FOUND);
    }
    if (StringUtils.hasText(cached)) {
        // 注意：反序列化异常时应主动删掉脏缓存，避免接口持续报错
        return json.readValue(cached, UserProfileVO.class);
    }

    UserEntity user = userMapper.selectById(userId);
    if (user == null) {
        stringRedisTemplate.opsForValue().set(key, "__NULL__", Duration.ofMinutes(1));
        throw new BizException(ErrorCode.USER_NOT_FOUND);
    }

    UserProfileVO vo = userConverter.toProfileVO(user);
    stringRedisTemplate.opsForValue().set(
        key,
        json.writeValueAsString(vo),
        randomTtl(Duration.ofMinutes(10))
    );
    return vo;
}
```

```java [事务提交后删缓存（TransactionSynchronization）]
@Transactional(rollbackFor = Exception.class)
public void updateUserProfile(UpdateUserCommand command) {
    userMapper.updateProfile(command.userId(), command.nickname(), command.avatar());

    // TransactionSynchronizationManager 基于当前线程 ThreadLocal 绑定事务回调
    // 只有 MySQL 真正 COMMIT 后才会触发 afterCommit，事务回滚不会误删缓存
    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            stringRedisTemplate.delete(RedisKeys.userProfile(command.userId()));
        }
    });
}
```
:::

为什么不能在 `@Transactional` 方法体里直接删缓存？因为事务尚未提交，一方面事务可能后续回滚导致白删；另一方面并发读请求会在提交前的窗口里查到 MySQL 旧值并回填进 Redis，造成持久脏数据。一致性要求更高时，可以同事务写 Outbox 发件箱表异步重试删缓存，或用 Canal/Debezium 订阅 Binlog 失效缓存。

## 6. 穿透、击穿与雪崩速览

完整治理方案见 [Redis 缓存异常治理](/notes/redis/cache-problems)，这里先记住三个问题的核心对策：

- **缓存穿透**（查根本不存在的数据，每次直穿 DB）：入口参数校验（拦掉 `id <= 0` 等非法请求）+ 空值缓存（短 TTL，使用 `"__NULL__"` 这类明确标记避免和空对象混淆）+ 布隆过滤器拦截明显不存在的 ID。
- **缓存击穿**（单个热点 key 过期瞬间，海量请求同时打 DB）：热点预热 + 逻辑过期异步刷新 + 回源互斥锁（加锁用 `SET NX PX` 唯一值，生产推荐 Redisson）：
  ```java
  String lockKey = key + ":lock";
  Boolean locked = stringRedisTemplate.opsForValue()
      .setIfAbsent(lockKey, UUID.randomUUID().toString(), Duration.ofSeconds(5));
  if (Boolean.TRUE.equals(locked)) {
      try {
          return loadFromDbAndRefreshCache(userId);
      } finally {
          // 生产环境必须用 Lua 校验唯一值后再删锁，防止误删他人锁
          stringRedisTemplate.delete(lockKey);
      }
  }
  Thread.sleep(50);
  return getUserProfile(userId);
  ```
- **缓存雪崩**（大批 key 同时失效或 Redis 整体不可用）：TTL 随机抖动 + 分批预热 + 本地缓存兜底 + 限流降级 + 主从/哨兵/Cluster 高可用。

## 7. Spring Boot 接入与 `@Cacheable` 边界

引入 `spring-boot-starter-data-redis`，配置超时与 Lettuce 连接池（详细序列化排坑见 [RedisTemplate JSON 序列化配置](/notes/redis/redis-template-json)）：

::: code-group
```yaml [application.yml]
spring:
  data:
    redis:
      host: localhost
      port: 6379
      timeout: 2s
      lettuce:
        pool:
          max-active: 16
          max-idle: 8
          min-idle: 2
```

```java [常规场景优先 StringRedisTemplate]
@Service
public class CacheService {

    private final StringRedisTemplate stringRedisTemplate;

    public CacheService(StringRedisTemplate stringRedisTemplate) {
        this.stringRedisTemplate = stringRedisTemplate;
    }

    public void put(String key, String value, Duration ttl) {
        stringRedisTemplate.opsForValue().set(key, value, ttl);
    }
}
```

```java [多对象模板统一 JSON 序列化（Spring Data Redis 4.x）]
@Bean
public RedisTemplate<String, Object> redisTemplate(RedisConnectionFactory connectionFactory,
                                                   ObjectMapper objectMapper) {
    RedisSerializer<String> stringSerializer = new StringRedisSerializer();
    GenericJacksonJsonRedisSerializer jsonSerializer =
        new GenericJacksonJsonRedisSerializer(objectMapper);

    RedisTemplate<String, Object> template = new RedisTemplate<>();
    template.setConnectionFactory(connectionFactory);
    template.setKeySerializer(stringSerializer);
    template.setHashKeySerializer(stringSerializer);
    template.setValueSerializer(jsonSerializer);
    template.setHashValueSerializer(jsonSerializer);
    template.afterPropertiesSet();
    return template;
}
```
:::

Spring 的 `@Cacheable` / `@CacheEvict` 注解适合规则极简的查询缓存：

```java
@Cacheable(cacheNames = "userProfile", key = "#userId", unless = "#result == null")
public UserProfileVO getUserProfile(Long userId) {
    return userRepository.getProfile(userId);
}

@CacheEvict(cacheNames = "userProfile", key = "#command.userId")
public void updateUserProfile(UpdateUserCommand command) {
    userRepository.updateProfile(command);
}
```

但只要涉及**空值缓存、随机 TTL、互斥回源、批量删多 key，或者缓存结构与返回 VO 不一致**，就不要硬套注解，自己封装一层缓存客户端把一致性逻辑摊在明面上。

## 8. 四个高频业务场景的正确姿势

### 分布式锁
最小语义是 `SET lock:order:10001 <unique-value> NX PX 10000`，释放必须用 Lua 脚本校验 value 后再删。适合防重提交、短时间资源互斥、定时任务抢占、缓存击穿互斥回源；不适合长事务或强一致资金操作。生产优先用 Redisson 并配好等待时间、租约/看门狗和 `finally` 释放（详见 [Redis 分布式锁](/notes/redis/distributed-lock)）。

### 计数与限流
直接先 `INCR` 再 `EXPIRE` 有一个经典漏洞：第一步成功、第二步网络断开会导致 key 永不过期。需要原子性时用 Lua 打包执行：

```lua
local current = redis.call("incr", KEYS[1])
if current == 1 then
    redis.call("expire", KEYS[1], ARGV[1])
end
return current
```

如果要做精确的**滑动窗口限流**，可以用 `ZSet` 以毫秒时间戳为 score、请求唯一 ID 为 member：每次写入后删掉窗口外旧记录并统计 `ZCARD`（同样建议放进 Lua 原子执行）：

```text
ZADD login:window:13800138000 <timestamp> <requestId>
ZREMRANGEBYSCORE login:window:13800138000 0 <now - window>
ZCARD login:window:13800138000
EXPIRE login:window:13800138000 <window>
```

### 排行榜
用 `ZSet` 累加分值并按倒序取 TopN，注意日榜/周榜/总榜分 key、设过期归档，拿到 TopN ID 后再批量回源查详情：

```java
String key = "mall:rank:product-hot:20240601";
stringRedisTemplate.opsForZSet().incrementScore(key, productId.toString(), 1);
stringRedisTemplate.expire(key, Duration.ofDays(3));
Set<String> top100 = stringRedisTemplate.opsForZSet().reverseRange(key, 0, 99);
```

### 库存绝不要只靠 Redis
千万不要觉得“Redis 快，直接 `DECR` 扣完就下单成功”——Redis 扣了但 MySQL 写单失败怎么办？取消订单怎么回补？Redis 宕机重启丢了最后一秒 AOF 怎么办？更稳的链路是分层配合：

<NoteFlow :steps="[
  { title: 'Redis 预热与前置拦截', desc: '活动开始前预热库存，利用内存高并发快速挡掉明显无货的流量。' },
  { title: '异步削峰（MQ）', desc: '通过拦截的请求投递下单/冻结消息到 MQ，把瞬时尖峰拉平。' },
  { title: 'MySQL 条件更新做最终扣减', desc: '执行 UPDATE sku_stock SET available_stock = available_stock - 1 WHERE sku_id = 10001 AND available_stock >= 1，受影响行数为 1 才算真正扣减成功。' },
  { title: '定时对账与补偿', desc: '定期核对 Redis 剩余库存、订单表与库存流水，修复偶发偏差。' }
]" />

## 9. 大 Key、热点 Key 与线上监控红线

- **大 Key**（单个 String 几 MB、Hash 几十万字段、List/Set/ZSet 无限增长）：拖慢传输、序列化、主从同步与扩容迁移，同步 `DEL` 甚至会直接卡死单线程。治理手段：按业务维度拆 key、集合加容量上限（如 `LTRIM`）、分页读取、删除改用异步 `UNLINK`、定期扫描告警。
- **热点 Key**（单 key 承载极高 QPS，Cluster 下打爆单 slot）：结合本地缓存（Caffeine）、key 分片、活动前预热、入口限流与逻辑过期异步刷新。
- **线上禁用 `KEYS *`**：`KEYS *` 会阻塞主线程扫全库，排查必须改用增量游标 `SCAN 0 MATCH mall:user:* COUNT 100`。
- **核心监控面板**：命中率、QPS、平均耗时与 P99、`SLOWLOG` 慢命令、内存使用率、连接数、key 总数与过期速率、大 key/热点 key 以及高危阻塞命令（`KEYS`、大范围 `HGETALL`/`SMEMBERS`）。

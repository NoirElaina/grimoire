---
title: Redisson 使用笔记
sidebarTitle: Redisson
---

# Redisson 使用笔记

> Redisson 不是“高级版 RedisTemplate”，它本质上是把 Redis 包装成了一组分布式的 Java 并发对象与同步器。在后端项目里，最常用、也最值得先把底层摸透的组件就是 `RLock`。

如果自己用原生 Redis 命令手写分布式锁，你得一路自己补齐：`SET NX PX` 原子加锁、唯一 value 身份凭证、Lua 校验释放、租约时间控制、等待超时与退避重试、后台自动续期、可重入计数以及当前线程持有校验。Redisson 把这些容易写漏的并发细节全部封进了标准化的 Java 同步器体系里。

## Redisson 的分布式同步器版图

刚接入 Redisson 时不要一口气把所有组件全往业务里塞，先把 `RLock` 用扎实，再按场景按需引入其他同步器。

<NoteTree :nodes="[
  {
    name: 'RedissonClient',
    tag: '客户端总入口',
    note: '底层基于 Netty 管理连接池与时间轮（HashedWheelTimer），负责创建各类分布式对象',
    children: [
      { name: 'RLock（getLock）', tag: '最常用', note: '非公平可重入分布式锁，底层用 Redis Hash 存 UUID:threadId -> 重入次数，支持看门狗自动续期' },
      { name: 'FairLock（getFairLock）', tag: '公平锁', note: '基于 Redis List（等待队列）+ ZSet（超时时间）按先来后到顺序拿锁，吞吐低于普通锁' },
      { name: 'RReadWriteLock（getReadWriteLock）', tag: '读写锁', note: '读读共享、读写/写写互斥，适合配置中心等极度读多写少场景' },
      { name: 'RSemaphore', tag: '信号量', note: '分布式并发度控制，允许最多 N 个线程同时进入资源池' },
      { name: 'RRateLimiter', tag: '限流器', note: '基于令牌桶算法的分布式接口/任务限流' },
      { name: 'RDelayedQueue', tag: '延迟队列', note: '借助 ZSet 定时扫描投递到目标队列，适合轻量级延迟任务' }
    ]
  }
]" />

## Spring Boot 接入与配置

最省事的方式是直接引入官方 Starter：

```xml
<dependency>
    <groupId>org.redisson</groupId>
    <artifactId>redisson-spring-boot-starter</artifactId>
</dependency>
```

如果不使用 Starter（例如项目里同时有多个 Redis 数据源，需要单独管控连接配置），可以手动注册 `RedissonClient` Bean，注意指定 `destroyMethod = "shutdown"` 确保停机时优雅释放 Netty 线程组和连接：

```java
@Configuration
public class RedissonConfig {

    @Bean(destroyMethod = "shutdown")
    public RedissonClient redissonClient(@Value("${spring.data.redis.host}") String host,
                                         @Value("${spring.data.redis.port}") int port) {
        Config config = new Config();
        config.useSingleServer()
            .setAddress("redis://" + host + ":" + port);
        return Redisson.create(config);
    }
}
```

如果 Redis 开启了认证密码，补上 `.setPassword(password)`：

```java
config.useSingleServer()
    .setAddress("redis://" + host + ":" + port)
    .setPassword(password);
```

::: warning 单机与集群配置不要混用
线上如果是 Redis Cluster，必须改用 `config.useClusterServers()`；如果是哨兵模式，用 `useSentinelServers()`。千万不要把本地开发的 `useSingleServer()` 直接复制到生产集群项目里，否则一旦主从切换或槽位迁移就会直接报错。
:::

## RLock 核心用法与底层等待机制

一段标准的缓存重建加锁代码长这样：

```java
public void rebuildProductCache(Long productId) {
    RLock lock = redissonClient.getLock("lock:product-cache:" + productId);

    boolean locked = false;
    try {
        locked = lock.tryLock(2, 10, TimeUnit.SECONDS);
        if (!locked) {
            return;
        }
        loadFromDbAndRefreshCache(productId);
    } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new BizException(ErrorCode.SYSTEM_BUSY);
    } finally {
        if (locked && lock.isHeldByCurrentThread()) {
            lock.unlock();
        }
    }
}
```

`lock.tryLock(waitTime, leaseTime, unit)` 三个参数的语义非常明确：

| 参数 | 含义 | 以 `tryLock(2, 10, SECONDS)` 为例 |
| :--- | :--- | :--- |
| `waitTime` | 最多愿意等多久去抢锁 | 最多等 2 秒，2 秒内抢不到返回 `false` |
| `leaseTime` | 抢到锁后多久自动释放 | 10 秒后硬性过期释放，**不会启动看门狗** |
| `unit` | 时间单位 | 秒（`TimeUnit.SECONDS`） |

### 没抢到锁时，Redisson 会不会疯狂死循环打爆 Redis？

不会。如果自己写 `while (!tryLock) { sleep(50); }`，高并发下大量线程会不断轮询 Redis，既浪费 CPU 又拉高网络流量。Redisson 底层用了 **Redis Pub/Sub + 本地 `Semaphore`** 的事件唤醒机制：

<NoteFlow :steps="[
  { title: '1. 执行加锁 Lua 脚本', desc: '检查 Hash 锁是否存在：不存在则写入 UUID:threadId = 1 并设 TTL；若已存在且 Field 匹配自己则重入计数 +1；若被别人持有，则返回锁的剩余存活时间 pttl。' },
  { title: '2. 订阅专属解锁频道', tag: 'Pub/Sub', desc: '没抢到锁且 waitTime 还没耗尽时，线程订阅 redisson_lock__channel:{lockKey} 频道，而不是空转轮询。' },
  { title: '3. 本地信号量阻塞等待', desc: '利用本地 Semaphore.tryAcquire(ttl) 进入休眠，阻塞时长取“剩余 waitTime”和“锁剩余 pttl”的较小值，彻底释放 CPU。' },
  { title: '4. 收到解锁广播立刻唤醒重试', desc: '持锁线程调用 unlock() 时，Lua 脚本删除 Key 并向该频道 PUBLISH 一条解锁消息，等待线程立刻被唤醒，重新发起抢锁竞争。' }
]" />

## 看门狗（Watchdog）到底该不该开

看门狗的触发规则很简单：
- **不传 `leaseTime`（或显式传 `-1`）**：Redisson 会启动看门狗。默认超时时间 `lockWatchdogTimeout` 为 30 秒，后台基于 Netty 时间轮每隔 `30 / 3 = 10 秒` 检查一次，只要客户端存活且仍持有锁，就自动续满 30 秒。
- **传了具体的 `leaseTime > 0`**：按固定租约倒计时，到期直接释放，**完全不走看门狗**。

但不要机械地觉得“只要开了看门狗就绝对安全”：
- 如果业务线程在锁内发生死锁或外部 HTTP 接口无限卡死，看门狗会一直忠实地帮它续期，导致其他线程长时间拿不到锁。
- 只有当客户端进程真正崩溃或失联，后台续期停止，锁才会在最多 30 秒后释放。
- 无论开不开看门狗，**长耗时操作都应该拆出临界区**（例如把远程调用、文件上传挪到锁外）。

工程上的务实选型：
- **短任务、可预期耗时**：直接传明确的 `leaseTime`（如防重复提交设 5 秒）。
- **耗时不稳定但必须互斥**：启用看门狗，同时严格收窄锁内代码并给下游调用配超时。
- **核心资损一致性**：Redisson 锁之外，必须配数据库唯一索引或条件更新兜底。

## 加锁失败处理与锁粒度设计

### 拿不到锁怎么办

最忌讳的错误是拿不到锁还继续往下跑：

```java
// 严重错误：锁失败后仍然冲进临界区
if (!locked) {
    createOrder(command);
}
```

正确的做法是根据业务语义给出明确降级或拦截响应：

| 业务场景 | 加锁失败后的合理动作 |
| :--- | :--- |
| 缓存重建 | 直接返回旧缓存值，或短暂休眠后重试读一次缓存 |
| 表单重复提交 | 抛出“请求处理中”异常，或查询并返回已生成的幂等结果 |
| 定时任务抢占 | 当前节点直接跳过，打印一条 info 日志即可 |
| 限量抢券 / 秒杀 | 快速返回“活动繁忙”或“已被领完” |

```java
if (!locked) {
    throw new BizException(ErrorCode.REQUEST_PROCESSING);
}
```

### 锁 Key 的粒度边界

锁 Key 必须精确贴合最小冲突资源：

- **合理粒度**：`lock:product-cache:20001`、`lock:order:create:user:10001`、`lock:coupon:receive:30001:10001`、`lock:job:daily-stat:20260607`。
- **粒度太粗**：写成 `lock:order`，全站所有用户的下单请求都被强行排成单队列，吞吐量直接腰斩。
- **粒度太细**：写成 `lock:order:create:user:10001:request:uuid`，每次请求生成一把新锁，谁也锁不住谁，形同虚设。

## 公平锁与读写锁

### 公平锁（`getFairLock`）

```java
RLock lock = redissonClient.getFairLock("lock:coupon:fair:" + couponId);
```

普通 `RLock` 在解锁唤醒时是所有等待线程一起抢（非公平），而公平锁在 Redis 里额外维护了一个 List（`redisson_lock_queue` 存排队线程）和一个 ZSet（`redisson_lock_timeout` 存每个排队线程的超时时间戳），严格按先来后到顺序交接锁，同时清理掉已经超时的死等节点。

- **适合**：对先后顺序敏感、不允许插队的排队业务。
- **不适合**：高吞吐秒杀、低延迟接口——额外的队列维护 Lua 逻辑会明显增加 Redis CPU 开销和延迟，不要默认使用。

### 读写锁（`RReadWriteLock`）

```java
RReadWriteLock readWriteLock = redissonClient.getReadWriteLock("lock:config:shop");
RLock readLock = readWriteLock.readLock();
RLock writeLock = readWriteLock.writeLock();
```

底层同样用 Hash 记录一个 `mode` 字段（`read` 或 `write`）：读锁之间可以并发叠加，写锁与任何读锁、写锁都互斥。

- **适合**：配置读取极频繁、更新极少，且更新期间绝对不允许读到中间态的场景。
- **不适合**：普通业务缓存读写（缓存直接走 Cache-Aside 即可）或数据库自身事务已足够保证一致性的简单场景。

## Redisson 与 RedisTemplate 的合理分工

不要因为引入了 Redisson，就把项目里所有 Redis 读写全换成 Redisson。三者各有最顺手的战场：

| 工具 | 主要定位 | 推荐场景 |
| :--- | :--- | :--- |
| `StringRedisTemplate` | 轻量字符串命令操作 | 简单 KV 缓存、计数器、TTL 控制、手动 JSON 字符串存储 |
| `RedisTemplate` | 泛型对象缓存与 Hash 操作 | 统一封装的业务对象缓存（配置好 JSON 序列化器后） |
| `RedissonClient` | 分布式并发控制与同步器 | `RLock` 分布式锁、`RRateLimiter` 限流器等并发原语 |

## 常见踩坑汇总

| 踩坑点 | 引发的后果 | 避坑动作 |
| :--- | :--- | :--- |
| `unlock()` 前不判归属 | 锁已过期或压根没拿到锁，直接抛 `IllegalMonitorStateException` | 必须在 `finally` 里先判 `locked && lock.isHeldByCurrentThread()` |
| 锁 Key 粒度过粗 | 无关业务互相阻塞，系统吞吐骤降 | Key 精确到最小冲突 ID（如 `skuId` / `userId`） |
| 写死过短的 `leaseTime` | 看门狗不生效，业务未跑完锁先被删，并发穿透 | 短任务留足余量，长任务或不确定耗时改用看门狗 |
| 锁内调用慢外部接口 | 锁持有时间不可控，排队线程大量超时 | 把远程 RPC / HTTP 挪出临界区，只锁核心读写段 |
| 忽略 `tryLock` 返回 `false` | 没拿到锁仍继续执行业务，锁完全失效 | 拿不到锁必须立刻中断、降级或抛异常 |
| 用锁替代数据库唯一索引 | 主从切换丢锁后产生重复脏数据 | 核心写入必须配唯一索引或条件更新兜底 |
| 吞掉 `InterruptedException` | 丢失线程中断标记，停机或线程池取消任务时卡死 | 在 `catch` 里调用 `Thread.currentThread().interrupt()` 恢复状态 |

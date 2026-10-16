---
title: Redis 分布式锁深度解析与生产实践
sidebarTitle: 分布式锁
---

# Redis 分布式锁：从内核机制到生产级高可用实践

在分布式系统架构中，多个服务节点并发访问共享资源时，JVM 内存级别的并发控制原语（如 `synchronized`、`ReentrantLock`）无法跨越进程边界。分布式锁的目标是提供跨进程、跨节点的临界区互斥保证。

然而，分布式环境天然存在网络分区、节点崩溃、GC 停顿以及异步时钟漂移等物理约束。基于 Redis 构建分布式锁并非简单的 `SETNX` 调用，而需要从并发安全理论、原子性脚本、自动续期以及高可用容灾等维度进行全链路的工程防御。

---

## 1. 分布式互斥的理论模型与安全约束

根据分布式系统理论，一个可靠的分布式锁必须满足以下核心安全属性：

1. **互斥性（Mutual Exclusion）**：在任意时刻，只能有一个客户端持有某指定资源的锁。
2. **防死锁（Deadlock Free）**：即使持有锁的客户端在临界区内崩溃或发生网络断连，锁最终必须能够被释放（通过租约过期机制 Lease / TTL）。
3. **容错性（Fault Tolerance）**：只要大多数 Redis 节点处于正常存活状态，客户端就能够正常执行加锁与释放锁操作。
4. **身份校验（Identity Verification）**：释放锁的请求必须来自于锁的持有者，严禁跨客户端误删他人的有效锁。

### 1.1 物理约束：异步网络与进程挂起（GC STW）

在现实系统中，非受控的进程暂停（如 Java JVM Full GC 导致的 Stop-The-World、虚拟化环境调度冻结、网络抖动等）对锁的安全性构成根本性威胁：

```mermaid
sequenceDiagram
    autonumber
    participant ClientA as 客户端 A (Node 1)
    participant Redis as Redis 集群
    participant ClientB as 客户端 B (Node 2)
    participant Storage as 数据库 / 存储层

    ClientA->>Redis: 获取分布式锁 (TTL = 10s)
    Redis-->>ClientA: 加锁成功
    Note over ClientA: 触发 Full GC (STW 持续 12s)<br/>客户端完全暂停执行
    Note over Redis: 10s 后锁自动过期释放
    ClientB->>Redis: 获取同一资源的锁
    Redis-->>ClientB: 加锁成功
    ClientB->>Storage: 执行业务写入操作
    Note over ClientA: GC 结束，线程恢复执行<br/>认为自己仍持有有效锁
    ClientA->>Storage: 执行业务写入操作 (并发冲突！)
```

这一时序暴露了基于租约机制（Lease）的天然缺陷：**客户端无法感知自身在临界区内经历的停顿时间**。因此，任何严格依赖分布式锁的系统，均需在存储层或协议层配合防重与单调递增防护（详见第 4 节）。

---

## 2. Redis 锁实现演进与内核机制

### 2.1 基础实现：SET key value NX PX

在早期的 Redis 2.6 之前，常见的做法是 `SETNX` 后紧接着执行 `EXPIRE`。由于这两个命令并非原子操作，若服务在执行完 `SETNX` 后发生宕机，该 key 将永远不会过期，导致永久死锁。

现代标准的单节点最小原子加锁命令为：

```bash
SET lock:order:10086 "uuid-node1-thread-42" NX PX 30000
```

* **`NX`**：仅当 key 不存在时才执行写入操作（Not Exist），保证互斥。
* **`PX 30000`**：设置 30000 毫秒（30 秒）的毫秒级硬过期时间，防止进程崩溃导致死锁。
* **`Value = 唯一令牌`**：必须由客户端生成全局唯一的标识符（如 `UUID + 节点ID + 线程ID`），作为释放锁时的所有权凭证。

### 2.2 释放锁的安全原子性：Lua 脚本

释放锁必须包含两步操作：验证锁所有者（GET）以及删除锁（DEL）。如果分步执行，在 GET 验证通过之后、DEL 执行之前发生超时，后续请求可能拿到新锁，导致当前客户端误删其他节点的锁。

利用 Redis 单线程执行队列的原子性，必须使用 Lua 脚本保证两步操作不可分割：

```lua
-- KEYS[1]: 锁的 key (如 lock:order:10086)
-- ARGV[1]: 当前线程持有的唯一令牌 (如 uuid-node1-thread-42)
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
```

---

## 3. 工业级可重入锁：Redisson RLock 源码拆解

在实际企业级开发中，手写 Lua 脚本存在三个无法忽视的工程硬伤：
1. **不可重入**：同线程递归调用时会导致自死锁。
2. **缺乏锁续期**：业务执行时间超过预设 TTL 时临界区被破坏。
3. **自旋等待消耗 CPU**：客户端加锁失败时只能通过循环轮询，缺乏高效的发布订阅通知。

Redisson 采用了基于 Redis Hash 结构的可重入锁方案，并配合后台守护任务（Watchdog）实现了自动化动态续期。

### 3.1 底层存储结构与加锁 Lua 源码

Redisson 的分布式锁并非 `String`，而是使用 `Hash` 结构：
* **Key**：锁标识名称（如 `lock:order:10086`）。
* **Field**：持有该锁的客户端实例与线程复合标识（`redissonConnectionManagerId:threadId`）。
* **Value**：当前线程的重入计数（integer）。

#### 加锁 Lua 脚本 (`RedissonLock.tryLockInnerAsync`)

```lua
-- KEYS[1]: 锁名称 (lock:order:10086)
-- ARGV[1]: 锁租约时间 (Lease Time, 毫秒)
-- ARGV[2]: 客户端标识:线程ID (复合唯一键)

-- 1. 锁不存在：直接加锁并设置重入计数为 1
if (redis.call('exists', KEYS[1]) == 0) then
    redis.call('hset', KEYS[1], ARGV[2], 1);
    redis.call('pexpire', KEYS[1], ARGV[1]);
    return nil;
end;

-- 2. 锁已存在，且持有者正是当前客户端与线程：重入计数自增 1，刷新 TTL
if (redis.call('hexists', KEYS[1], ARGV[2]) == 1) then
    redis.call('hincrby', KEYS[1], ARGV[2], 1);
    redis.call('pexpire', KEYS[1], ARGV[1]);
    return nil;
end;

-- 3. 锁被其他线程持有：返回当前锁剩余的生存时间 (PTTL)，供客户端退避等待
return redis.call('pttl', KEYS[1]);
```

#### 解锁 Lua 脚本 (`RedissonLock.unlockInnerAsync`)

```lua
-- KEYS[1]: 锁名称
-- KEYS[2]: 广播释放通知的 Channel 频道
-- ARGV[1]: 解锁广播消息类型
-- ARGV[2]: 锁续期时间
-- ARGV[3]: 客户端标识:线程ID

-- 1. 如果锁不存在或持有者不匹配：说明是非法释放，返回 nil
if (redis.call('hexists', KEYS[1], ARGV[3]) == 0) then
    return nil;
end;

-- 2. 重入计数自减 1
local counter = redis.call('hincrby', KEYS[1], ARGV[3], -1);

-- 3. 若自减后计数仍大于 0，说明存在多层重入未退出，重置过期时间后退出
if (counter > 0) then
    redis.call('pexpire', KEYS[1], ARGV[2]);
    return 0;
else
    -- 4. 计数已归零，彻底删除锁 key，并向 Pub/Sub 频道广播解锁通知
    redis.call('del', KEYS[1]);
    redis.call('publish', KEYS[2], ARGV[1]);
    return 1;
end;
```

### 3.2 Watchdog（看门狗）后台续期引擎

若用户在调用 `tryLock` 时未显式指定 `leaseTime`（即传 `-1`），Redisson 将启用 Watchdog 守护线程机制：

```mermaid
sequenceDiagram
    autonumber
    participant App as 业务线程
    participant Redisson as Redisson 客户端 (Watchdog)
    participant Redis as Redis 服务端

    App->>Redisson: lock.tryLock() (未指定 leaseTime)
    Redisson->>Redis: 执行加锁 Lua，默认 TTL = 30s
    Redis-->>Redisson: 加锁成功
    Redisson->>Redisson: 注册到 Netty 时间轮 (HashedWheelTimer)<br/>周期 = 30s / 3 = 10s
    Redisson-->>App: 进入业务临界区

    loop 每隔 10 秒触发续期
        Redisson->>Redis: 执行异步 Lua 检查持有者并重置 TTL 为 30s
        Redis-->>Redisson: 续期成功
    end

    App->>Redisson: lock.unlock()
    Redisson->>Redis: 执行解锁 Lua，DEL 锁并广播
    Redisson->>Redisson: 停止并注销时间轮调度任务
```

* **时间轮调度**：底层由 Netty 的 `HashedWheelTimer` 驱动，每隔 `lockWatchdogTimeout / 3`（默认 $30 / 3 = 10$ 秒）向 Redis 发送一次 `HEXISTS + PEXPIRE` 异步指令。
* **崩溃退出**：一旦业务进程宕机，守护任务随进程销毁停止，Redis 中的锁在最多 30 秒后由于租约耗尽自然释放，彻底避免死锁。

---

## 4. 生产级工程落地：Spring Boot 3 + Redisson 实践

### 4.1 核心依赖与连接池配置

在 Spring Boot 3 中引入官方 Starter：

```xml
<dependency>
    <groupId>org.redisson</groupId>
    <artifactId>redisson-spring-boot-starter</artifactId>
    <version>3.30.0</version>
</dependency>
```

生产环境中必须针对网络拓扑调优连接参数（以哨兵/集群为例）：

```yaml
spring:
  data:
    redis:
      redisson:
        config: |
          clusterServersConfig:
            idleConnectionTimeout: 10000
            connectTimeout: 5000
            timeout: 3000
            retryAttempts: 3
            retryInterval: 1500
            masterConnectionPoolSize: 64
            slaveConnectionPoolSize: 32
            nodeAddresses:
              - "redis://10.0.1.10:6379"
              - "redis://10.0.1.11:6379"
              - "redis://10.0.1.12:6379"
            readMode: "MASTER"
            subscriptionConnectionPoolSize: 50
          threads: 16
          nettyThreads: 32
```

### 4.2 声明式注解 + SpEL 动态解析切面

为避免在业务逻辑中侵入大量的 `tryLock` / `finally unlock` 模板代码，生产环境通常采用基于自定义注解与 AOP 的封装方案。

#### 注解定义

```java
package com.grimoire.core.lock.annotation;

import java.lang.annotation.*;
import java.util.concurrent.TimeUnit;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@Documented
public @interface DistributedLock {

    /**
     * 锁的资源标识前缀
     */
    String prefix();

    /**
     * SpEL 表达式，用于从方法入参中动态提取唯一标识
     * 例如: "#orderDTO.orderNo" 或 "#userId"
     */
    String key();

    /**
     * 等待获取锁的最大超时时间，默认 3 秒
     */
    long waitTime() default 3L;

    /**
     * 锁自动释放的租约时间，默认 -1（启用看门狗自动续期）
     */
    long leaseTime() default -1L;

    TimeUnit timeUnit() default TimeUnit.SECONDS;

    /**
     * 加锁失败时的策略：FAST_FAIL（抛异常）、BLOCKING（等待重试）
     */
    LockFailStrategy onFail() default LockFailStrategy.FAST_FAIL;
}
```

#### AOP 核心切面实现

```java
package com.grimoire.core.lock.aspect;

import com.grimoire.core.lock.annotation.DistributedLock;
import com.grimoire.core.lock.exception.DistributedLockException;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.reflect.MethodSignature;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.DefaultParameterNameDiscoverer;
import org.springframework.expression.EvaluationContext;
import org.springframework.expression.Expression;
import org.springframework.expression.spel.standard.SpelExpressionParser;
import org.springframework.expression.spel.support.StandardEvaluationContext;
import org.springframework.stereotype.Component;

import java.lang.reflect.Method;

@Aspect
@Component
public class DistributedLockAspect {

    private static final Logger log = LoggerFactory.getLogger(DistributedLockAspect.class);

    private final RedissonClient redissonClient;
    private final SpelExpressionParser parser = new SpelExpressionParser();
    private final DefaultParameterNameDiscoverer discoverer = new DefaultParameterNameDiscoverer();

    public DistributedLockAspect(RedissonClient redissonClient) {
        this.redissonClient = redissonClient;
    }

    @Around("@annotation(distributedLock)")
    public Object handleLock(ProceedingJoinPoint joinPoint, DistributedLock distributedLock) throws Throwable {
        String lockKey = buildLockKey(joinPoint, distributedLock);
        RLock lock = redissonClient.getLock(lockKey);

        boolean isAcquired = false;
        try {
            long waitTime = distributedLock.waitTime();
            long leaseTime = distributedLock.leaseTime();
            TimeUnit timeUnit = distributedLock.timeUnit();

            isAcquired = lock.tryLock(waitTime, leaseTime, timeUnit);
            if (!isAcquired) {
                log.warn("[DistributedLock] 获取锁超时: key={}, waitTime={}{}", lockKey, waitTime, timeUnit);
                throw new DistributedLockException("系统繁忙，请稍后重试");
            }

            log.debug("[DistributedLock] 获取锁成功: key={}", lockKey);
            return joinPoint.proceed();

        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DistributedLockException("获取分布式锁线程被中断", e);
        } finally {
            // 严禁释放非当前线程持有的锁
            if (isAcquired && lock.isHeldByCurrentThread()) {
                lock.unlock();
                log.debug("[DistributedLock] 锁已安全释放: key={}", lockKey);
            }
        }
    }

    private String buildLockKey(ProceedingJoinPoint joinPoint, DistributedLock lock) {
        MethodSignature signature = (MethodSignature) joinPoint.getSignature();
        Method method = signature.getMethod();
        Object[] args = joinPoint.getArgs();

        EvaluationContext context = new StandardEvaluationContext();
        String[] paramNames = discoverer.getParameterNames(method);
        if (paramNames != null) {
            for (int i = 0; i < paramNames.length; i++) {
                context.setVariable(paramNames[i], args[i]);
            }
        }

        Expression expression = parser.parseExpression(lock.key());
        String dynamicKey = expression.getValue(context, String.class);
        return lock.prefix() + ":" + dynamicKey;
    }
}
```

#### 业务调用示例

```java
@Service
public class OrderDomainService {

    @DistributedLock(
        prefix = "lock:order:create",
        key = "#dto.userId + ':' + #dto.productSkuId",
        waitTime = 2,
        leaseTime = -1 // 启用 Watchdog
    )
    public OrderVO createOrder(OrderCreateDTO dto) {
        // 临界区业务操作：库存校验、预占库存、落单
        return executeCreatePipeline(dto);
    }
}
```

---

## 5. 生产极端故障场景与终极防护

### 5.1 异步复制与主从脑裂丢锁（Replication Gap）

由于 Redis 的主从复制（Master-Replica）采用**异步复制协议**，以保证极致的低延迟与高吞吐。然而这一机制打破了强一致性：

```mermaid
sequenceDiagram
    autonumber
    participant ClientA as 客户端 A
    participant Master as Redis Master (故障前)
    participant Sentinel as Sentinel / Raft
    participant Slave as Redis Slave (新 Master)
    participant ClientB as 客户端 B

    ClientA->>Master: SET lock:order 123 NX (加锁成功)
    Master-->>ClientA: OK
    Note over Master,Slave: 异步复制队列积压<br/>Master 突发宕机，数据未同步到 Slave
    Sentinel->>Slave: 检测到主节点故障，将 Slave 提升为 Master
    ClientB->>Slave: SET lock:order 456 NX (加锁请求)
    Slave-->>ClientB: OK (加锁成功！此时出现双写并发)
```

#### 对策评估：Redlock 算法真的适用吗？

Redis 作者提出了 **Redlock** 算法：客户端向 $N$ 个互不相干的独立 Redis Master 节点并行发起加锁请求，只有当在超过半数（$N/2 + 1$）的节点上都加锁成功且耗时小于有效时间，才认定加锁成功。

但在工业实践中，分布式系统专家 Martin Kleppmann 指出了 Redlock 的重大缺陷：
1. **强依赖物理时钟漂移**（Node NTP 同步异常时会破坏租约有效性）。
2. **运维复杂度极高**：需要维护 5 个完全独立的单节点实例，且与主流集群（Redis Cluster、Twemproxy）拓扑不兼容。
3. **未能解决 GC STW** 导致的锁过期后并发双写问题。

**业界工程共识**：
对于 Redis 分布式锁，优先将其定位为**“高并发访问的拦截器与降级削峰工具”**，而非绝对不可破的最终事实唯一源。对于金融交易、资金划扣等严格场景，必须通过**存储层单调版本号或数据库强一致校验**作为兜底防线。

---

### 5.2 终极防护：Fencing Token（单调递增令牌）

为解决进程暂停（GC STW）导致持锁状态被动失效后的脏写问题，Martin Kleppmann 提出了 Fencing Token 机制：

```mermaid
sequenceDiagram
    autonumber
    participant ClientA as 客户端 A
    participant LockService as 锁服务 (ZooKeeper / Redis 计数器)
    participant ClientB as 客户端 B
    participant Storage as 数据库 / 存储层 (校验 Token)

    ClientA->>LockService: 获取锁
    LockService-->>ClientA: 成功获取锁，携带单调递增 token = 33
    Note over ClientA: 发生长时间 GC STW 停顿，锁自动过期

    ClientB->>LockService: 获取锁
    LockService-->>ClientB: 成功获取锁，携带单调递增 token = 34
    ClientB->>Storage: 写入数据 (包含 token = 34)
    Storage->>Storage: 记录当前最高 token = 34 (写入成功)

    Note over ClientA: GC 结束恢复执行
    ClientA->>Storage: 尝试写入数据 (携带过期 token = 33)
    Storage-->>ClientA: 拒绝写入！当前 token(33) < 存储记录(34)
```

在 MySQL 数据库落地时，即通过条件更新与版本控制：

```sql
UPDATE account_balance
SET balance = balance - 100,
    lock_version = #{fencingToken}
WHERE account_id = #{accountId}
  AND lock_version < #{fencingToken};
```

---

## 6. 监控指标与排障手册

生产环境运行分布式锁时，必须建立对应的观测指标告警：

### 6.1 核心 Metrics 监控清单

| 指标名称 | 推荐告警阈值 | 异常原因诊断 |
| :--- | :--- | :--- |
| **锁获取耗时（Acquire Latency）** | P99 > 50ms | Redis 慢查询（Slowlog）、网络延迟抖动、连接池打满 |
| **加锁失败率（Failure Rate）** | > 5%（非促销期） | 锁粒度过粗引起高热点竞争、业务处理过慢未及时释放 |
| **持有锁时间（Hold Duration）** | P99 > 5s | 临界区内存在耗时 RPC、慢 SQL 调用或死循环 |
| **客户端等待队列深度** | > 100 | Netty 线程池或连接池耗尽，排队阻塞严重 |

### 6.2 线上应急排查命令

当线上突发加锁阻塞或排队时，执行以下排查命令：

```bash
# 1. 查询当前是否有长时间执行的慢命令阻塞单线程循环
redis-cli -h 127.0.0.1 -p 6379 SLOWLOG GET 10

# 2. 检查是否有客户端连接积压或输入缓冲区暴涨
redis-cli -h 127.0.0.1 -p 6379 CLIENT LIST | grep -E 'cmd=eval|cmd=set'

# 3. 实时监控加锁频次与命令流量
redis-cli -h 127.0.0.1 -p 6379 MONITOR | grep 'lock:'

# 4. 查看指定锁当前的内部 Hash 状态与 TTL
redis-cli -h 127.0.0.1 -p 6379 HGETALL lock:order:10086
redis-cli -h 127.0.0.1 -p 6379 PTTL lock:order:10086
```

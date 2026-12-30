---
title: Redis 分布式锁
sidebarTitle: 分布式锁
---

# Redis 分布式锁

在单机应用里，用 Java 自带的 `synchronized` 或 `ReentrantLock` 就能锁住多线程。但现在的服务基本都是多台机器集群部署，用户的请求会被负载均衡分发到不同的服务器上，Java 内存里的锁只能管住当前 JVM 进程，管不着别的机器。

分布式锁的目的很纯粹：**跨多台服务器控制并发，让分布在不同机器上的同一个业务，在同一时刻只能有一个线程在执行。**

## 原生 Redis 怎么实现一把靠谱的锁

如果项目比较轻量，不想引入 Redisson 这种较重的第三方库，用 Redis 原生命令就能实现一套标准的分布式锁。但看似简单的“加锁”和“解锁”，每一步都有绕不开的原子性坑。

### 加锁：一条复合命令搞定互斥与防死锁

标准做法是使用一条原子的复合命令：

```bash
SET lock:order:10086 "随机UUID" NX PX 10000
```

每一个参数在底层都有严格的设计考虑：

- **`lock:order:10086`（键名）**：锁在 Redis 中是以 String 结构存储的，用来标识具体要锁定的资源对象。
- **`"随机UUID"`（锁的值）**：当前线程生成的唯一令牌（比如 `UUID.randomUUID().toString()`）。它的核心作用是**身份凭证**。在分布式并发场景下，每个请求必须携带自己专属的标记，后续只有持有该凭证的线程才有权利释放这把锁，防止其他人误删。
- **`NX`（Not Exist）**：只有当这个 key 不存在时才允许写入。Redis 服务端核心命令执行是单线程的，当多个请求同时到达时，Redis 会排队执行：第一个到达的请求写入成功并返回 `OK`（代表成功拿到了锁）；后续的请求发现 key 已经存在，直接返回 `nil`（代表拿锁失败）。这是实现互斥性的物理基础。
- **`PX 10000`**：设置该 key 在 10000 毫秒（10 秒）后自动删除。这是一种**防死锁的租约兜底机制**。如果业务服务器在拿到锁之后突然遭遇硬件故障、断电、或者进程被强行杀死，导致代码没能走完解锁流程，Redis 会在 10 秒后把这个 key 自动清理掉，确保其他服务器不会被永久卡死。

::: warning 为什么不能拆成 `SETNX` + `EXPIRE` 两步
在 Redis 2.6.12 之前，很多人习惯先调 `SETNX`，再调 `EXPIRE`。这在生产中极其危险：它们是两次独立的网络请求，如果第一步执行成功后服务器恰好宕机，第二步没发出去，这个 key 就会永远留在 Redis 里，造成全系统永久死锁。`SET ... NX PX` 是 Redis 官方原生支持的复合参数，底层在单线程的一次命令执行里原子完成。
:::

### 解锁：必须用 Lua 脚本做“比对 + 删除”

释放锁不能简单地直接执行 `DEL lock:order:10086`，必须编写一段 Lua 脚本在 Redis 内部原子执行：

```lua
-- KEYS[1] 是锁名 (如 lock:order:10086)
-- ARGV[1] 是当前线程当初加锁时存入的唯一 UUID
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
```

为什么必须先比对 UUID 再删？如果不比对，生产环境很容易出现连锁误删事故：

<NoteFlow :steps="[
  { title: '线程 A 加锁成功', tag: 'T = 0s', desc: '拿到锁，设置 10 秒过期时间，开始执行业务。' },
  { title: '业务卡顿导致租约提前到期', tag: 'T = 10s', desc: '线程 A 遇到慢查询或外部接口超时，整整跑了 12 秒；但在第 10 秒时，Redis 已经把锁自动删除了。' },
  { title: '线程 B 顺利加锁进入临界区', tag: 'T = 10.5s', desc: '线程 B 发现 key 不存在，成功写入自己的锁并开始执行业务。' },
  { title: '线程 A 无校验直接 DEL', tag: 'T = 12s · 事故', desc: '线程 A 执行完毕直接调用 DEL，把线程 B 正在持有的锁强行删掉；紧接着线程 C 也能冲进来，互斥机制彻底崩溃。' }
]" />

那为什么不能在 Java 里先 `GET` 出来判断相等，再发一条 `DEL`？因为“读取比对”和“删除”仍然是两次网络往返。就在 `GET` 返回相等、准备发 `DEL` 的极小缝隙里，锁依然可能刚好到期被别人抢走，照样发生误删。

Redis 执行 Lua 脚本时，会把整个脚本作为一个**不可分割的原子操作**放进单线程命令队列里执行，脚本运行期间不会插入任何其他客户端命令，这才从根本上保证了“检查凭证”和“确认删除”的原子性。

## 锁的 Key 怎么设计

锁的粒度直接决定系统的并发上限。粒度太粗，无关请求全被串行化，水平扩展能力归零；粒度太细或没对齐冲突实体，该挡住的并发又挡不住。

核心原则只有一条：**精确锁定最小的冲突实体，无关的并发请求绝不互相阻塞**，命名遵循 `业务前缀:模块:最小冲突资源ID`。

| 业务场景 | 推荐 Key 格式 | 设计细节与理由 |
| :--- | :--- | :--- |
| **商品库存扣减** | `lock:sku:stock:10086` | **按单品 SKU 维度加锁**。买 iPhone 的用户和买 iPad 的用户互不影响；即使同一款手机，买黑色和买白色的也是独立 SKU，并发互不冲突。如果错按店铺 ID 甚至全局加锁，全站用户都会被迫排队。 |
| **用户接口防连击** | `lock:order:submit:user:888` | **按登录用户 ID 维度加锁**。只用来防止同一个用户由于手抖或弱网重试同时提交两笔相同的订单，不同用户之间完全并行。 |
| **第三方支付结果回调** | `lock:pay:callback:sn:20261016001` | **按外部支付交易流水号加锁**。微信或支付宝在通知商户系统时，网络抖动可能在同一毫秒内推送多条相同回调。按流水号加锁，保证第 1 笔处理入账，后续重复通知拿不到锁直接安全返回成功。 |
| **定时任务多机调度抢占** | `job:lock:daily:settlement:20261016` | **任务名称 + 执行日期**。保证多台机器集群部署时，当天的日终清算任务全集群只会被 1 台机器抢到执行一次，带上日期后缀还能防止历史任务残留影响。 |

## 企业级落地：Redisson 可重入与看门狗机制

在稍微复杂的业务里，手写原生命令会遇到两个很棘手的问题：**不可重入**和**业务耗时不确定**。工程里通常直接引入经过大量生产验证的 Redisson（核心入口是 `RedissonClient` 和分布锁接口 `RLock`）。

### 可重入性怎么在 Redis 里实现

原生 String 结构的锁是不可重入的：如果方法 A 拿到了锁，它内部调用的下游方法 B 也申请同一把锁，同一个线程就会因为自己挡住自己而发生自死锁。

Redisson 底层放弃了 String，改用 Redis 的 **`Hash`** 结构来存锁：

- **Key**：锁的名字（如 `lock:order:10086`）。
- **Field**：当前客户端唯一实例 ID + 线程 ID（`UUID:threadId`），用来精确区分“哪台机器上的哪个线程”。
- **Value**：整型数字，充当重入计数器。

当前线程第一次拿到锁时，Lua 脚本写入这个 Field 并将计数器置为 `1`；同一调用栈内再次进入同一把锁时，Lua 发现 Field 匹配当前线程，直接执行 `HINCRBY` 把计数器累加为 `2` 并刷新过期时间；每次调用 `unlock()` 时计数器减 `1`；直到计数器归 `0`，才真正执行 `DEL` 删掉这个 Key，并向对应的 Pub/Sub 频道广播解锁消息唤醒等待线程。

### 看门狗（Watchdog）自动续期时序

微服务里业务耗时很难 100% 预估（受数据库慢查询、Full GC 暂停、网络抖动影响）。超时设短了，业务多跑两秒锁就提前过期；超时设长了，服务器突然断电，其他机器就得干等很久。

Redisson 通过后台看门狗线程平衡了这两个矛盾：

<NoteFlow :steps="[
  { title: '1. 加锁成功，写入默认租约 30 秒', tag: '业务线程 -> Redis', desc: '通过 Lua 脚本写入 Hash 锁，设置初始 TTL 为 lockWatchdogTimeout（默认 30 秒）。' },
  { title: '2. 注册后台延时续期任务', tag: '业务线程 -> HashedWheelTimer', desc: 'Redisson 基于 Netty 的时间轮 HashedWheelTimer 调度一个延时任务，触发间隔为 30s / 3 = 10 秒。' },
  { title: '3. 周期性校验并重置 TTL', tag: '每 10 秒循环', desc: '只要业务线程仍在运行，后台任务每隔 10 秒向 Redis 发送一段轻量 Lua 脚本：确认该 Field 仍存在，就执行 PEXPIRE 把 TTL 重新刷满到 30 秒，然后递归调度下一次 10 秒任务。' },
  { title: '4. 正常解锁或宕机自愈', tag: '生命周期收尾', items: ['正常结束：业务调用 unlock() 释放 Redis 锁，同时注销时间轮里的续期任务。', '进程宕机：如果服务器断电、断网或被 kill -9 强杀，后台守护线程随进程消亡，无法继续续命，锁最多 30 秒后自然到期释放，不会永久死锁。'] }
]" />

### 看门狗的生效条件与高频陷阱

这是用 Redisson 时最容易踩错的细节：

```java
// 写法 1：开启看门狗（不传 leaseTime，或者显式传 -1）
lock.lock();
lock.tryLock(3, -1, TimeUnit.SECONDS);

// 写法 2：彻底关闭看门狗（手动传了大于 0 的超时时间）
lock.lock(10, TimeUnit.SECONDS);
lock.tryLock(3, 10, TimeUnit.SECONDS);
```

Redisson 源码在收到 `leaseTime > 0` 时，会认为开发者打算自己严格控制锁的存活时间，**直接跳过启动看门狗定时器的分支**。也就是说，不管业务跑没跑完，到了第 10 秒，Redis 都会把锁硬性删掉。

- **必须开看门狗**：转账、下单、扣库存这类核心链路，耗时无法 100% 锁定，必须确保业务退出临界区前锁不提前丢失。
- **建议写死超时**：轻量防刷、防重复点击、或者明确超过某时间就该放弃的短任务。

## 生产级实战：三种常见落地范式

### 方案一：封装通用锁模板（最推荐）

如果让每个开发者在各自业务方法里手写 `try-finally`，很容易漏写 `isHeldByCurrentThread()` 校验，甚至在异常分支漏掉解锁。仿照 Spring 的 `TransactionTemplate` 封装一个函数式模板类，是大型工程里最干净的做法。

```java
package com.grimoire.core.lock;

import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

@Component
public class RedisLockTemplate {

    private static final Logger log = LoggerFactory.getLogger(RedisLockTemplate.class);
    private final RedissonClient redissonClient;

    public RedisLockTemplate(RedissonClient redissonClient) {
        this.redissonClient = redissonClient;
    }

    /**
     * 自动加锁并执行无返回值的业务
     */
    public void execute(String lockKey, long waitTime, Runnable task) {
        execute(lockKey, waitTime, () -> {
            task.run();
            return null;
        });
    }

    /**
     * 自动加锁并执行有返回值的业务
     *
     * @param lockKey  锁的名字
     * @param waitTime 最多等待拿锁的时间（秒）
     * @param supplier 要在锁内执行的具体业务代码
     * @return 业务返回结果
     */
    public <T> T execute(String lockKey, long waitTime, Supplier<T> supplier) {
        RLock lock = redissonClient.getLock(lockKey);
        boolean isLocked = false;
        try {
            // waitTime: 最长等待时间，超时未拿到锁返回 false
            // leaseTime: 传 -1，自动启动看门狗后台续期机制
            isLocked = lock.tryLock(waitTime, -1, TimeUnit.SECONDS);

            if (!isLocked) {
                log.warn("[分布式锁] 获取锁超时，资源处于竞争状态: lockKey={}", lockKey);
                throw new RuntimeException("系统繁忙，请稍后重试");
            }

            return supplier.get();

        } catch (InterruptedException e) {
            // 捕获线程中断信号并恢复中断状态
            Thread.currentThread().interrupt();
            log.error("[分布式锁] 获取锁被外部线程中断: lockKey={}", lockKey, e);
            throw new RuntimeException("系统操作被中断", e);
        } finally {
            // 1. 确认确实拿到了锁 (isLocked == true)
            // 2. 确认当前线程仍是持有者再调 unlock，防止抛出 IllegalMonitorStateException
            if (isLocked && lock.isHeldByCurrentThread()) {
                lock.unlock();
                log.debug("[分布式锁] 锁已安全释放: lockKey={}", lockKey);
            }
        }
    }
}
```

在业务 Service 中调用时，完全不需要再关心繁琐的加解锁模板代码：

```java
@Service
public class InventoryService {

    @Autowired
    private RedisLockTemplate lockTemplate;
    @Autowired
    private SkuMapper skuMapper;

    public void deductStock(Long skuId, int count) {
        String lockKey = "lock:sku:stock:" + skuId;

        // 竞争锁 -> 看门狗自动续期 -> 执行更新 -> finally 安全释放
        lockTemplate.execute(lockKey, 3, () -> {
            skuMapper.deductStock(skuId, count);
            return null;
        });
    }
}
```

### 方案二：接口防用户连击（快速拦截模式）

针对用户手抖连续点击下单按钮、或移动端弱网自动重试的场景，目标不是让第二个请求排队，而是**瞬间识别并拒绝后发请求**。

```java
@Service
public class OrderService {

    @Autowired
    private RedissonClient redissonClient;

    public String submitOrder(String userId, OrderDTO orderDTO) {
        // 锁粒度：精确到单个用户
        String lockKey = "lock:order:submit:user:" + userId;
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 拿不到锁立刻返回 false，绝不排队等待
            // leaseTime = 5 秒: 防重复点击设 5 秒硬超时足够，不开启看门狗
            boolean acquired = lock.tryLock(0, 5, TimeUnit.SECONDS);
            if (!acquired) {
                return "请勿重复点击，订单正在处理中";
            }

            return doProcessOrder(userId, orderDTO);

        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "系统繁忙";
        } finally {
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

### 方案三：集群定时任务抢占执行（单节点跑批）

在集群部署里，Spring 内置的 `@Scheduled` 定时任务会在所有机器上到点同时触发。为了保证全集群只有 1 台机器跑批，其余节点需要以无等待方式抢占执行权：

```java
@Component
public class DailySettlementJob {

    private static final Logger log = LoggerFactory.getLogger(DailySettlementJob.class);
    @Autowired
    private RedissonClient redissonClient;

    // 每天凌晨 2 点执行
    @Scheduled(cron = "0 0 2 * * ?")
    public void runJob() {
        String lockKey = "job:lock:daily:settlement";
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 抢不到直接跳过，绝不排队
            // leaseTime = 30 分钟: 设合理上限防死锁，略小于调度周期
            if (lock.tryLock(0, 30, TimeUnit.MINUTES)) {
                try {
                    log.info("[定时任务] 当前节点抢到调度锁，开始执行清算批处理...");
                    executeHeavyJob();
                } finally {
                    lock.unlock();
                }
            } else {
                log.info("[定时任务] 其他集群节点正在执行，当前节点安全跳过本次调度");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
```

## 生产环境最核心的两个避坑点

### 外锁内事务：防止事务还没提交、锁先放了

很多人习惯直接在带 Spring `@Transactional` 注解的方法体内部加锁和解锁，这在并发下会留下致命的穿透窗口。

Spring 的 `@Transactional` 是通过 AOP 动态代理实现的，真正的 `COMMIT` 发生在目标方法返回之后、退出代理类之前。如果你在方法体内部的 `finally` 里释放了锁，时序就会变成这样：

<NoteFlow :steps="[
  { title: '线程 A 进入代理，开启事务并加锁', desc: 'Spring 代理执行 BEGIN；进入方法后线程 A 拿到分布式锁，在事务里把库存从 1 改成了 0。' },
  { title: '方法末尾 finally 提前解锁', tag: '灾难时间窗', desc: '线程 A 在方法内部释放了分布式锁，但此时还没退出 Spring 代理，数据库事务尚未 COMMIT。' },
  { title: '线程 B 瞬间抢到锁并读到旧库存', desc: '线程 B 在这一毫秒抢到锁，开启新事务查询数据库——因为线程 A 还没提交，线程 B 读到的库存依然是 1。' },
  { title: '双双提交，超卖发生', desc: '线程 A 提交事务（库存变 0），线程 B 紧接着也扣减并提交，数据直接被扣成负数或超卖。' }
]" />

正确的做法是**锁在最外层，事务在最内层**：加锁在事务开启之前完成，解锁在事务彻底 `COMMIT` 之后执行。用 `TransactionTemplate` 显式划定事务边界，比嵌套 Bean 调用更清晰可靠：

```java
@Service
public class SafeStockService {

    @Autowired
    private RedissonClient redissonClient;
    @Autowired
    private TransactionTemplate transactionTemplate;
    @Autowired
    private SkuMapper skuMapper;

    public void deduct(Long skuId, int count) {
        RLock lock = redissonClient.getLock("lock:sku:stock:" + skuId);

        lock.lock(); // 1. 事务开启前完成加锁
        try {
            // 2. 在锁保护下开启并完整提交数据库事务
            transactionTemplate.execute(status -> {
                Sku sku = skuMapper.selectByIdForUpdate(skuId);
                if (sku.getStock() < count) {
                    throw new RuntimeException("库存不足");
                }
                skuMapper.deductStock(skuId, count);
                return null;
            }); // 3. 走到这里，数据库事务已经 100% 完成 COMMIT

        } finally {
            // 4. 事务落盘后再释放分布式锁，彻底消除并发空档
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

### 数据库条件更新兜底：应对 Redis 主从切换丢锁

在高可用架构下必须面对一个客观事实：**Redis 的主从复制默认是异步的**。客户端 A 在 Master 上写入锁并收到 `OK` 后，如果 Master 还没来得及把这条写命令同步给 Replica 就突发断电，哨兵（Sentinel）或 Cluster 把 Replica 提升为新 Master，新 Master 内存里根本没有这把锁。此时客户端 B 再来加锁也能成功，两个客户端同时进入临界区。

官方曾提出过多节点红锁（Redlock）算法，但工程里实际落地的极少：一方面它要求部署至少 5 个完全独立的物理主节点，和云厂商托管的主从/集群形态不兼容，运维和网络开销大；另一方面它强依赖节点物理时钟的稳定性，虚拟化环境里的时钟跳跃和 GC 停顿都可能打破其安全性前提。

真实工程里性价比最高的解法是**分层防御**：让 Redis 分布式锁在前面挡住 99.99% 的并发洪峰，保护数据库不被打垮；对金额划扣、核心库存这类敏感资产，在 SQL 层面带上条件过滤，利用 InnoDB 主键行锁做终极兜底：

```sql
UPDATE sku_stock
SET available_stock = available_stock - 1
WHERE sku_id = 10086
  AND available_stock >= 1;
```

执行完更新后，Java 代码检查受影响行数 `rows`：`rows == 1` 说明扣减成功；`rows == 0` 说明库存已不足，直接抛业务异常回滚事务。就算遇到极罕见的 Redis 主从切换丢锁，两笔请求同时打进数据库，MySQL 针对同一主键行的排他行锁（X 锁）也会强行把它们串行化，第二笔请求因 `available_stock >= 1` 不满足返回 `0`，从数学上断绝超卖的可能。

关于主从切换、Redlock 争议、Fencing Token 与 ZooKeeper/etcd 选型的完整故障分析，见 [Redis 分布式锁故障场景](/notes/redis/distributed-lock-failover)。

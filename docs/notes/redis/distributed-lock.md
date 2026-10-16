---
title: Redis 分布式锁
sidebarTitle: 分布式锁
---

# Redis 分布式锁

在单机应用里，用 Java 自带的 `synchronized` 或 `ReentrantLock` 就能锁住多线程。但现在服务都是多台机器集群部署，用户的请求会被负载均衡分发到不同的服务器上，Java 内存里的锁只能管住当前 JVM 进程，管不着别的机器。

分布式锁的目的很纯粹：**跨多台服务器控制并发，让分布在不同机器上的同一个业务，在同一时刻只能有一个线程在执行。**

---

## 1. 基础实现：原生 Redis 怎么做？

如果项目比较轻量，不想引入 Redisson 这种较重的第三方库，用 Redis 原生命令就能实现一套标准的分布式锁。

### 1.1 加锁命令与参数详解

标准做法是使用一条原子的复合命令：

```bash
SET lock:order:10086 "随机UUID" NX PX 10000
```

每一个参数在底层都有严格的设计考虑：

* **`lock:order:10086`（键名）**：锁在 Redis 中是以 String 结构存储的，用来标识你具体要锁定的资源对象。
* **`"随机UUID"`（锁的值）**：当前线程生成的唯一令牌（比如 `UUID.randomUUID().toString()`）。它的核心作用是**身份凭证**。在分布式并发场景下，每个请求必须携带自己专属的标记，后续只有持有该凭证的线程才有权利释放这把锁，防止其他人误删。
* **`NX`（Not Exist）**：只有当这个 key 不存在时才允许写入。Redis 服务端是单线程处理命令的，当多个请求同时到达时，Redis 会排队执行：第一个到达的请求写入成功并返回 `OK`（代表成功拿到了锁）；后续的请求发现 key 已经存在，直接返回 `nil`（代表拿锁失败）。这是实现互斥性的物理基础。
* **`PX 10000`**：设置该 key 在 10000 毫秒（10 秒）后自动删除。这是一种**防死锁的租约兜底机制**。如果业务服务器在拿到锁之后突然遭遇硬件故障、断电、或者进程被强行杀死，导致代码没能走完解锁流程，Redis 会在 10 秒后把这个 key 自动清理掉，确保其他服务器不会被永久卡死。

> **底层注意**：
> 在 Redis 2.6.12 之前，很多人习惯写成两步：先调 `SETNX`，再调 `EXPIRE`。这在生产中是极其危险的。因为这是两次独立的网络请求，如果第一步执行成功后服务器恰好宕机，第二步没有发出去，这个 key 就会永远留在 Redis 里，造成全系统永久死锁。现在的 `SET ... NX PX` 是 Redis 官方支持的原生复合参数，底层由单线程在一次操作中原子完成。

---

### 1.2 解锁逻辑与 Lua 脚本机制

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

#### 为什么必须比对 UUID 才能删？
如果不比对 UUID，在生产环境中会引发严重的连锁误删事故：
1. 线程 A 拿到了锁，设置了 10 秒超时。
2. 线程 A 在执行业务时遭遇了偶发的慢查询或外部接口卡顿，整整执行了 12 秒。
3. 但在第 10 秒时，Redis 的租约到期，自动将线程 A 的锁删除了。
4. 此时线程 B 前来加锁，发现 key 不存在，顺利加锁成功并开始执行业务。
5. 线程 A 在第 12 秒终于执行完毕，如果不做校验直接调用 `DEL`，**它就会把线程 B 正在持有的锁给强行删掉**！
6. 接着线程 C 也能加锁进来，导致整个分布式锁的互斥机制彻底崩溃。

#### 为什么必须用 Lua 脚本执行这两步？
“读取比对（GET）”和“删除（DEL）”是两步操作。如果在 Java 代码里先 `GET` 出来判断相等，再发一条 `DEL`，在两次网络请求的极小缝隙间，锁依然有可能刚好到期被别人拿走，从而再次发生误删。

Redis 执行 Lua 脚本时，会把整个脚本作为一个**不可分割的原子事务**放入命令队列执行。在脚本运行期间，其他任何客户端发来的请求都必须排队等待，这就从根本上保证了“检查凭证”与“确认删除”的绝对原子性。

---

## 2. 锁的 Key 怎么设计？

锁的粒度直接决定了系统的并发上限。如果锁的粒度太粗，会导致系统丧失水平扩展能力；如果锁的粒度太细或没对齐，又会导致该挡的冲突没挡住。

### 2.1 规范设计：业务前缀 + 模块 + 最小冲突资源 ID

锁的定义原则是：**精确锁定最小的冲突实体，无关的并发请求绝不互相阻塞。**

| 业务场景 | 推荐 Key 格式 | 设计细节与理由 |
| :--- | :--- | :--- |
| **商品库存扣减** | `lock:sku:stock:10086` | **按单品 SKU 维度加锁**。买 iPhone 的用户和买 iPad 的用户互不影响；即使同一款手机，买黑色和买白色的也是独立的 SKU，并发互不冲突。如果错误地以店铺 ID 甚至全局加锁，会导致全站用户被迫单线程排队。 |
| **用户接口防连击** | `lock:order:submit:user:888` | **按登录用户 ID 维度加锁**。只用来防止同一个用户由于手抖或弱网重试同时提交两笔相同的订单。不同用户之间各自加各自的锁，完全并行。 |
| **第三方支付结果回调** | `lock:pay:callback:sn:20261016001` | **按外部支付交易流水号加锁**。微信或支付宝在通知商户系统时，网络抖动可能在同一毫秒内推送多条相同的回调通知。通过订单流水号加锁，保证第 1 笔通知处理订单入账，后续重复通知拿不到锁直接安全返回成功。 |
| **定时任务多机调度抢占** | `job:lock:daily:settlement:20261016` | **任务名称 + 执行日期**。保证在多台机器集群部署时，当天的日终清算任务在全集群中只会被 1 台机器抢到并执行一次，且带上日期后缀能防止历史任务残留影响。 |

---

## 3. 企业级落地：Redisson 与看门狗（Watchdog）怎么做？

在稍微复杂的真实业务中，手写命令会遇到两个难以妥善处理的问题：**不可重入**与**业务耗时不确定**。工业界普遍采用经过大量生产检验的 Redisson。

### 3.1 可重入性的底层实现机制
* **痛点**：原生 String 结构的锁是不可重入的。如果方法 A 拿到了锁，在其调用的下游内部方法 B 里也声明了需要同一把锁，同一个线程就会因为自己拿不到锁而永久卡死（发生自死锁）。
* **Redisson 的做法**：Redisson 底层放弃了 String，改用 Redis 的 **`Hash`** 结构存储：
  * **Key**：锁的名字（如 `lock:order:10086`）。
  * **Field**：当前客户端唯一实例标识 + 线程 ID（如 `uuid:threadId`）。
  * **Value**：整型数字，充当重入计数器。
* **执行过程**：当前线程第一次拿到锁时，写入数据并将计数器置为 1；若后续在同一调用栈内再次进入同一把锁，Redisson 发现 Field 匹配当前线程，便执行 `hincrby` 将计数器累加为 2；每次执行 `unlock()` 时将计数器减 1；直到计数器减到 0 时，才真正将这个 Key 从 Redis 中彻底删除并发布广播。

---

### 3.2 看门狗（Watchdog）自动续期的运作时序

在真实微服务中，业务耗时充满不确定性（受数据库慢查询、GC 暂停、网络抖动等因素影响）：
* 超时设短了：业务偶尔执行慢了一两秒，锁提前被删，并发冲进来引发数据混乱。
* 超时设长了：万一执行任务的服务器突然断电宕机，其他机器必须干等几十分钟才能接替。

Redisson 通过看门狗机制完美平衡了这二者：

```mermaid
sequenceDiagram
    autonumber
    participant App as 业务线程
    participant Watchdog as Redisson 看门狗 (后台定时器)
    participant Redis as Redis 服务端

    App->>Redis: 加锁成功 (写入初始超时 30 秒)
    App->>Watchdog: 向 Netty 时间轮注册延时续期任务
    
    Note over Watchdog: 每隔 10 秒 (30s / 3) 触发一次
    loop 只要业务还在运行
        Watchdog->>Redis: 发送 Lua 脚本：若锁仍由当前线程持有，刷新 TTL 为 30 秒
        Redis-->>Watchdog: 续期成功
    end

    App->>Redis: 业务执行完成，调用 unlock() 释放锁
    App->>Watchdog: 显式注销后台续期任务
```

1. **初始租约**：在加锁时，Redisson 默认写入 30 秒过期时间。
2. **周期续期**：加锁成功的同时，Redisson 内部会基于 Netty 的高效时间轮（`HashedWheelTimer`）启动一个后台定时任务。这个任务每隔 `30 / 3 = 10 秒` 触发一次，向 Redis 执行一段轻量脚本，只要当前线程还持有这把锁，就重新将过期时间加满到 30 秒。
3. **宕机自愈**：如果运行业务的服务器发生物理断电、网络失联、或被系统 `kill -9` 强杀，后台守护线程自然随进程消亡，无法继续向 Redis 发送续命请求。此时留在 Redis 里的锁在最多 30 秒后就会自然到期释放，不会造成死锁。

---

### 3.3 看门狗的生效条件与高频使用陷阱

这是在实际使用 Redisson 时最容易被忽视的细节：

```java
// 写法 1：开启看门狗（不传 leaseTime，或者显式传 -1）
lock.lock();
lock.tryLock(3, -1, TimeUnit.SECONDS);

// 写法 2：彻底关闭看门狗（手动传了大于 0 的超时时间）
lock.lock(10, TimeUnit.SECONDS); 
lock.tryLock(3, 10, TimeUnit.SECONDS);
```

* **底层机制分析**：
  Redisson 源码内部在接收到大于 0 的 `leaseTime` 参数时，会判定开发者希望由自己来严格管控锁的生命周期，**因此会直接跳过启动看门狗定时器的逻辑**。这意味着无论你的业务有没有执行完，一旦到了 10 秒，Redis 都会无情地将锁硬性删除。
* **业务选型原则**：
  * **必须使用看门狗的场景**：涉及转账、下单、扣库存等核心链路，业务执行时间无法 100% 确定，必须保证业务在退出临界区前锁绝对不丢失。
  * **建议写死超时时间的场景**：轻量级防刷、防重复点击、或者执行超时就必须立刻中断放弃的任务。

---

## 4. 生产级实战方案（核心代码与详细解析）

在企业级工程中，有三种最常见的落地代码范式。

### 方案一：封装通用锁模板（最推荐，彻底消灭重复模板代码）

如果让每个研发人员都在各自的方法里手动写 `try-finally`，非常容易漏写持锁人校验，甚至在异常时漏掉解锁。通过封装类似 Spring `TransactionTemplate` 的函数式模板类，是大型工程中最标准、最清爽的做法。

#### 1. 锁模板通用工具类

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
     * @param lockKey 锁的名字
     * @param waitTime 最多等待拿锁的时间（秒）
     * @param supplier 要在锁内执行的具体业务代码
     * @return 业务返回结果
     */
    public <T> T execute(String lockKey, long waitTime, Supplier<T> supplier) {
        RLock lock = redissonClient.getLock(lockKey);
        boolean isLocked = false;
        try {
            // 参数解析：
            // waitTime: 最长等待时间，超时未拿到锁返回 false
            // leaseTime: 传 -1，自动启动看门狗后台续期机制
            isLocked = lock.tryLock(waitTime, -1, TimeUnit.SECONDS);
            
            if (!isLocked) {
                log.warn("[分布式锁] 获取锁超时，资源处于竞争状态: lockKey={}", lockKey);
                throw new RuntimeException("系统繁忙，请稍后重试");
            }

            // 执行真正的业务逻辑
            return supplier.get();

        } catch (InterruptedException e) {
            // 捕获线程中断信号并恢复中断状态
            Thread.currentThread().interrupt();
            log.error("[分布式锁] 获取锁被外部线程中断: lockKey={}", lockKey, e);
            throw new RuntimeException("系统操作被中断", e);
        } finally {
            // 安全释放保护：
            // 1. 确保当前确实拿到了锁才去释放 (isLocked == true)
            // 2. 确保当前线程确实是这把锁的持有者才调 unlock，防止抛出 IllegalMonitorStateException
            if (isLocked && lock.isHeldByCurrentThread()) {
                lock.unlock();
                log.debug("[分布式锁] 锁已安全释放: lockKey={}", lockKey);
            }
        }
    }
}
```

#### 2. 在业务 Service 中使用

业务代码完全解耦了分布式锁的底层细节，不需要处理任何繁琐的 `try-finally`：

```java
@Service
public class InventoryService {

    @Autowired
    private RedisLockTemplate lockTemplate;
    @Autowired
    private SkuMapper skuMapper;

    public void deductStock(Long skuId, int count) {
        String lockKey = "lock:sku:stock:" + skuId;

        // 一行代码完成：竞争锁 -> 看门狗自动续期 -> 执行更新 -> finally 安全释放
        lockTemplate.execute(lockKey, 3, () -> {
            skuMapper.deductStock(skuId, count);
            return null;
        });
    }
}
```

---

### 方案二：接口防用户连击（快速拦截模式）

针对用户手抖、连续点击下单按钮，或者移动端弱网自动重试的场景，系统的需求是**快速识别并拒绝后发请求**，而不是让后面的请求排队等待。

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
            // 参数细节：
            // waitTime = 0: 尝试拿锁，拿不到立刻返回 false，绝不排队等待
            // leaseTime = 5 秒: 防重复点击设 5 秒硬超时足够了，不需要开启看门狗
            boolean acquired = lock.tryLock(0, 5, TimeUnit.SECONDS);
            if (!acquired) {
                // 拿不到锁说明前一个请求正在处理中，给前端友好的防重提示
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

---

### 方案三：集群定时任务防多机并发执行（抢占模式）

在集群部署环境中，Spring 内置的 `@Scheduled` 定时任务在所有服务器上都会到达设定时间点同时触发。为了保证全集群只有 1 台机器跑批，其余机器需要以**无等待、非阻塞的方式抢占执行权**：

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
            // waitTime = 0: 抢不到直接返回 false，绝不排队
            // leaseTime = 30 分钟: 设置合理上限防死锁，略小于调度周期的间隔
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

---

## 5. 生产环境最核心的 2 个避坑要点

这是在实际代码评审（Code Review）和线上排障中最容易被忽视的深水区。

### 要点一：外锁内事务原则（防止事务未提交锁先被释放）

很多开发者习惯在带有 Spring `@Transactional` 注解的方法内部加锁和解锁，这会引发严重的并发穿透事故：

#### 事故发生的底层原理分析
Spring 的 `@Transactional` 是通过动态代理实现的，代理逻辑会在方法执行完毕后才向数据库发送 `COMMIT` 命令。

如果在方法体内部解锁，整个调用时序如下：
1. 线程 A 获取分布式锁成功。
2. 线程 A 的事务由 Spring 代理开启（`BEGIN`）。
3. 线程 A 执行数据库更新（内存中将库存从 1 改为 0）。
4. 线程 A 走到方法末尾的 `finally` 块，**将分布式锁主动释放掉了**！
5. **灾难时间窗**：此时线程 A 的方法还没彻底退出代理类，**数据库事务尚未提交**！
6. 线程 B 在这一毫秒恰好发起请求，瞬间成功抢到了这把刚刚释放的锁。
7. 线程 B 开启事务读取数据库，**读到的依然是线程 A 尚未提交的旧库存（依然是 1）**！
8. 线程 A 提交事务（库存变 0）；线程 B 随后也提交事务（库存再减 1），超卖事故发生。

#### 解决方案：确保锁在最外层，事务在最内层
加锁动作必须在事务开启之前完成；释放锁动作必须在事务彻底 `COMMIT` 之后执行。

推荐使用 `TransactionTemplate` 显式包裹事务边界：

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
        
        lock.lock(); // 1. 在事务开启前完成加锁
        try {
            // 2. 在锁的严密保护下，开启并完整提交数据库事务
            transactionTemplate.execute(status -> {
                Sku sku = skuMapper.selectByIdForUpdate(skuId);
                if (sku.getStock() < count) {
                    throw new RuntimeException("库存不足");
                }
                skuMapper.deductStock(skuId, count);
                return null;
            }); // 3. 到达此处，数据库事务已保证 100% 完成了 COMMIT
            
        } finally {
            // 4. 事务彻底持久化完毕后，再解开分布式锁，彻底消除并发空档
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

---

### 要点二：数据库条件更新兜底（应对 Redis 主从切换丢锁）

在技术方案评审和高可用架构设计中，必须面对一个客观现实：**Redis 的主从复制协议是异步的**。

#### 丢锁的机理剖析
1. 客户端 A 访问 Redis Master 节点，成功写入了锁。
2. Master 节点向客户端 A 返回了成功响应。
3. 紧接着，Master 节点尚未将该 key 同步给 Slave 节点，硬件突发断电宕机。
4. 哨兵集群（Sentinel）或 Cluster 协调器感知到主节点失联，自动将 Slave 节点提升为新的 Master。
5. 新的 Master 内存中根本没有客户端 A 刚刚写入的这把锁。
6. 此时客户端 B 前来加锁，在新的 Master 上加锁成功，导致两个客户端同时进入了受保护的临界区。

#### 为什么工业界不推荐使用 Redlock？
官方曾提出过多节点红锁（Redlock）算法，但国内一线互联网大厂在实际生产中极少采用：
* 它要求部署至少 5 个完全独立的物理主节点，无法与云厂商托管的主从/集群架构兼容，运维和网络调用成本极高。
* 它强依赖所有节点物理时钟的严格同步，在云原生和虚拟机环境下，NTP 时钟跳跃和虚拟化停顿很容易破坏其数学前提。

#### 真实工程的最优解：分布式锁 + 数据库条件更新
工业界的最优实践是：**让 Redis 分布式锁负责拦截 99.99% 的瞬时并发洪峰；对于金额划扣、核心库存等敏感资产，在数据库 SQL 层面必须带上条件过滤（利用数据库行锁做终极兜底）**：

```sql
UPDATE sku_stock 
SET available_stock = available_stock - 1 
WHERE sku_id = 10086 
  AND available_stock >= 1;
```

* **运行逻辑**：
  在执行更新语句后，Java 代码必须检查返回值（受影响行数 `rows`）：
  * 若 `rows == 1`：代表扣减成功。
  * 若 `rows == 0`：代表当前库存已不足，业务层直接抛出业务异常触发事务回滚。
* **架构价值**：
  平时 99.99% 的请求都在 Redis 层被直接挡住或排队，不会压垮数据库；即便遇到罕见的 Redis 主从切换丢锁事件，两笔请求同时打入数据库，MySQL 内部针对同一主键行所施加的排他行锁（X 锁）会强行将二者串行化，第二笔请求执行 SQL 时因为条件不满足返回 0，从数学上彻底断绝超卖的可能。

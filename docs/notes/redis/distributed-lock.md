---
title: Redis 分布式锁
sidebarTitle: 分布式锁
---

# Redis 分布式锁

在单机应用里，用 Java 自带的 `synchronized` 或 `ReentrantLock` 就能锁住并发线程。但现在服务都是多台机器集群部署，请求分散在不同的服务器上，Java 内存锁就管不着别的机器了。

分布式锁的目的很纯粹：**跨多台机器控制并发，让同一个资源在同一时刻只有一个人能操作。**

---

## 1. 基础实现：原生 Redis 怎么做？

如果你不想引入第三方大库，用 Redis 原生命令就能实现一套最小可用的分布式锁。

### 1.1 加锁命令
标准做法是一行原子命令：

```bash
SET lock:order:10086 "随机UUID" NX PX 10000
```

* **`lock:order:10086`**：锁的名字，锁哪个资源就填谁。
* **`"随机UUID"`**：钥匙标记。每次生成唯一随机数（如 UUID），用来证明“这把锁是我加的”。
* **`NX`**：只有 key 不存在时才写入成功（保证互斥）。
* **`PX 10000`**：10 秒后自动过期（防死锁兜底）。

> **注意**：必须用单条命令写入，不要分步先 `SETNX` 再 `EXPIRE`，否则机器突发断电会导致永久死锁。

### 1.2 解锁脚本
释放锁的标准做法是使用 Lua 脚本，先比对 UUID 再删除：

```lua
-- KEYS[1] 是锁名，ARGV[1] 是当前线程存的 UUID
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
```

> **注意**：必须比对 UUID，防止业务偶尔卡顿超时、锁被 Redis 自动删除后，误删了后续其他线程新加的锁。

---

## 2. 锁的 Key 怎么设计？

锁的粒度决定了系统的并发性能：**Key 的范围要尽量精准，只锁最小冲突单元**。

**命名规范**：`业务前缀:模块:最小冲突资源ID`

| 业务场景 | 推荐 Key 规范 | 说明 |
| :--- | :--- | :--- |
| **商品扣库存** | `lock:sku:stock:10086` | 只锁具体单品 SKU，买不同商品的用户互不阻塞 |
| **用户防重复点击** | `lock:order:submit:user:888` | 只锁具体用户，一个人连击不影响其他人下单 |
| **第三方支付回调** | `lock:pay:callback:sn:20261016001` | 只锁具体支付流水号，防微信/支付宝重复回调并发处理 |
| **整点定时任务抢占** | `job:lock:daily:settlement:20261016` | 带上任务名与日期，保证当天集群只执行一次 |

> **注意**：切忌加全局粗粒度锁（如 `lock:order`），否则全站用户同时排队，并发直接归零。

---

## 3. 企业级落地：Redisson 怎么做？

实际业务开发推荐直接用 Redisson，它帮我们解决了两个手写锁的核心痛点：**支持可重入**与**看门狗自动续期**。

### 3.1 看门狗（Watchdog）自动续期怎么跑？
在不确定业务具体耗时的情况下，Redisson 的看门狗机制可以自动为锁“续命”：

```mermaid
sequenceDiagram
    autonumber
    participant App as 业务线程
    participant Watchdog as Redisson 看门狗 (后台定时器)
    participant Redis as Redis 服务端

    App->>Redis: 加锁成功 (默认初始超时 = 30 秒)
    App->>Watchdog: 启动后台定时器
    
    Note over Watchdog: 每隔 10 秒 (30s 的 1/3) 检查一次
    loop 只要业务还在执行
        Watchdog->>Redis: 检查锁依然存在，刷新过期时间为 30 秒
        Redis-->>Watchdog: 续期成功
    end

    App->>Redis: 业务执行完毕，调用 unlock() 释放锁
    App->>Watchdog: 停止后台定时器
```

* **自动续期**：初始分配 30 秒超时，后台定时器每隔 10 秒检查一次，只要业务还在跑就重置为 30 秒。
* **宕机兜底**：若服务器突然断电宕机，后台定时器停止，30 秒后 Redis 里的锁自动消失，绝不死锁。

> **注意（高频坑点）**：
> * 只有在调用 `lock.lock()` 或 `lock.tryLock(waitTime, -1, unit)`（不传或传 -1）时，看门狗才会启动。
> * 如果代码里显式传了大于 0 的具体时间（如 `lock.tryLock(3, 10, TimeUnit.SECONDS)`），**看门狗会彻底关闭**，到点直接硬删锁。

---

## 4. 生产常用实战方案（核心实现）

### 方案一：封装通用锁模板（最推荐，彻底告别重复 try-finally）

在实际项目中，手写模板代码不仅啰嗦，还容易漏掉 `finally unlock`。封装一个通用的函数式模板类是业界的标准做法：

#### 1. 锁模板工具类

```java
@Component
public class RedisLockTemplate {

    @Autowired
    private RedissonClient redissonClient;

    /**
     * 自动加锁执行业务，执行完毕自动安全释放
     *
     * @param lockKey 锁的名字
     * @param waitTime 最长等待拿锁时间（秒）
     * @param supplier 要执行的业务逻辑
     */
    public <T> T execute(String lockKey, long waitTime, Supplier<T> supplier) {
        RLock lock = redissonClient.getLock(lockKey);
        boolean locked = false;
        try {
            // leaseTime 传 -1，默认启用看门狗自动续期
            locked = lock.tryLock(waitTime, -1, TimeUnit.SECONDS);
            if (!locked) {
                throw new RuntimeException("系统繁忙，请稍后重试");
            }
            return supplier.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RuntimeException("加锁被中断", e);
        } finally {
            // 安全释放：只有当前线程持有的锁才释放
            if (locked && lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

#### 2. 业务使用示例（一行代码搞定）

```java
@Service
public class StockService {

    @Autowired
    private RedisLockTemplate lockTemplate;

    public void deduct(Long skuId, int count) {
        String lockKey = "lock:sku:stock:" + skuId;
        
        // 自动完成：加锁 -> 自动续期 -> 执行业务 -> 安全释放
        lockTemplate.execute(lockKey, 3, () -> {
            doDeductInDb(skuId, count);
            return null;
        });
    }
}
```

---

### 方案二：接口防重复点击（快速拦截）

用户连击或弱网重试时，用 `tryLock` 快速拦截并发，无需排队等待：

```java
@Service
public class OrderService {

    @Autowired
    private RedissonClient redissonClient;

    public String submitOrder(String userId, OrderDTO orderDTO) {
        String lockKey = "lock:order:submit:user:" + userId;
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 抢不到直接放弃，不排队、不等待
            // leaseTime = 5 秒: 防重复点击不需要太久，5 秒足够
            if (!lock.tryLock(0, 5, TimeUnit.SECONDS)) {
                return "请勿重复点击，订单正在处理中";
            }

            return doSubmit(orderDTO);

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

### 方案三：集群定时任务防多台机器重复跑

多台机器部署相同的定时任务，使用非阻塞互斥抢占，只有 1 台执行，其余机器直接跳过：

```java
@Component
public class DailySettlementJob {

    @Autowired
    private RedissonClient redissonClient;

    @Scheduled(cron = "0 0 2 * * ?")
    public void runJob() {
        String lockKey = "job:lock:daily:settlement";
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 抢不到直接退出，绝不排队
            // leaseTime = 30 分钟: 设置合理上限防死锁
            if (lock.tryLock(0, 30, TimeUnit.MINUTES)) {
                try {
                    log.info("抢锁成功，开始跑批...");
                    executeHeavyJob();
                } finally {
                    lock.unlock();
                }
            } else {
                log.info("其他机器已在执行该任务，当前节点跳过");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
```

---

## 5. 两个核心避坑要点

### 要点一：外锁内事务（防止事务未提交锁先被释放）

在结合 Spring `@Transactional` 使用时，务必注意执行顺序：

* **核心原则**：**加锁必须在事务开启之前，释放锁必须在事务彻底 commit 之后。**
* **为什么**：如果锁在事务方法内部释放，锁一旦解开，但数据库事务还没提交，其他并发线程瞬间冲进来依然会读到旧数据，引发超卖。

**推荐写法**：在锁内调用带事务的方法，或使用 `TransactionTemplate` 显式提交：

```java
public void safeDeduct(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 在锁的内部开启并完成事务提交
        transactionTemplate.execute(status -> {
            skuMapper.deductStock(skuId);
            return null;
        }); // 事务在此处已彻底 COMMIT
    } finally {
        lock.unlock(); // 事务提交完毕后再释放锁，万无一失
    }
}
```

---

### 要点二：数据库条件更新兜底（防 Redis 主从切换丢锁）

Redis 主从同步是异步的。极端情况下（主节点刚拿到锁还没同步给从节点就宕机，从节点升级为主节点），新主节点上锁可能丢失。

**终极保险**：涉及资金与核心库存，**数据库执行更新语句时必须自带条件过滤**：

```sql
UPDATE sku_stock 
SET available_stock = available_stock - 1 
WHERE sku_id = 10086 AND available_stock >= 1;
```

* 只要受影响行数为 0，说明库存已不足，业务直接回滚报错。
* **Redis 分布式锁负责拦截 99.99% 的并发流量，数据库条件更新做最后 0.01% 的兜底防线**，两者配合形成严密闭环。

---

## 6. 快速自查清单

- [ ] 加锁使用单条原子命令（`SET key uuid NX PX 10000`）。
- [ ] 释放锁使用 Lua 脚本先校验 uuid 再删除。
- [ ] Key 命名精确到最小冲突单元（`前缀:资源ID`），严禁加全局大锁。
- [ ] 需要自动续期时，Redisson 调用时不传具体的 `leaseTime`。
- [ ] 涉及数据库事务时，遵循“外锁内事务”原则，事务提交后再解开锁。
- [ ] 核心库存与金额扣减，数据库 SQL 必须带 `where stock >= 1` 兜底。

---
title: Redis 分布式锁
sidebarTitle: 分布式锁
---

# Redis 分布式锁

在单机应用里，用 Java 自带的 `synchronized` 或 `ReentrantLock` 就能锁住多线程。但现在服务都是多台机器集群部署，请求分散在不同的服务器上，Java 内存锁就管不着别的机器了。

分布式锁的目的很简单：**让多台机器上的同一个业务，同一时间只有一个人能执行，其他人要么等着，要么直接返回失败。**

---

## 1. 核心原理：加锁与解锁就两件事

### 1.1 加锁命令

加锁最核心的命令就一行：

```bash
SET lock:order:10086 "随机UUID" NX PX 10000
```

* **`lock:order:10086`**：锁的名字，锁哪个资源就填谁（比如某个商品、某个用户）。
* **`"随机UUID"`**：钥匙的标记。每人生成一个唯一的随机数（比如 UUID），**用来证明“这把锁是我加的”**。
* **`NX`**：只有 key 不存在时才写入。如果别人已经加锁了，命令返回失败。
* **`PX 10000`**：10 秒后自动删除。防止程序突然死机崩溃，锁永远不释放导致死锁。

> **千万不要分两步写**（先 `SETNX` 再 `EXPIRE`）：如果刚执行完第一步服务器突然断电，过期时间没设成功，锁就永远死在 Redis 里了。

### 1.2 为什么解锁必须用 Lua 脚本？

释放锁不能直接 `DEL lock:order:10086`，因为直接删除会**误删别人的锁**：

1. 线程 A 拿到锁，设置了 10 秒超时。
2. 线程 A 业务太慢（比如调外部接口花了 12 秒），10 秒一到，Redis 自动把锁删了。
3. 线程 B 跑过来加锁成功。
4. 这时线程 A 终于跑完了，执行 `DEL`，**结果把线程 B 刚加的锁给删掉了**！

为了安全释放，必须先检查：**“当前锁里的值是不是我当初存的 UUID？是才删，不是不删”**。

这两步必须放在一个 Lua 脚本里发给 Redis 原子执行：

```lua
-- 如果值匹配，说明是自己加的锁，执行删除；否则返回 0
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
```

---

## 2. 锁的 Key 怎么起？（防止锁太大或锁太小）

实际开发中，Key 的粒度设计极其关键：
* **锁太粗**：比如直接写 `lock:order` 或 `lock:stock`。结果一个人下单，全平台所有用户都在排队，系统并发瞬间跌为 0。
* **锁太细或没锁对**：锁了非唯一标识，并发冲突根本没拦住。

**命名铁律**：**`业务前缀 + 最小冲突资源唯一ID`**

| 业务场景 | 推荐 Key 格式 | 说明 |
| :--- | :--- | :--- |
| **商品扣库存** | `lock:sku:stock:10086` | 精确到单品 SKU，买不同商品的用户互不影响 |
| **用户防重复点击** | `lock:order:submit:user:888` | 精确到单用户，只拦住该用户自己的连击 |
| **第三方支付回调** | `lock:pay:callback:sn:20261016001` | 精确到具体支付流水号，防微信/支付宝重复通知 |
| **整点定时任务抢占** | `job:lock:daily:settlement:20261016` | 带上任务名与日期，只保证当天任务单实例执行 |

---

## 3. Redisson 与看门狗（自动续期机制）

自己手写 `SET NX PX` 适合简单场景，但实际业务里往往需要处理**可重入**和**业务超时自动续期**，通常直接用成熟的 Redisson。

### 3.1 看门狗怎么跑的？

业务执行时间往往很难提前猜准：设短了怕锁提前飞掉，设长了怕机器宕机其他人傻等。

看门狗的逻辑非常省心：
```mermaid
sequenceDiagram
    autonumber
    participant App as 业务线程
    participant Watchdog as Redisson 看门狗 (后台定时器)
    participant Redis as Redis 服务端

    App->>Redis: 加锁成功 (默认初始超时 = 30 秒)
    App->>Watchdog: 启动后台定时器
    
    Note over Watchdog: 每隔 10 秒 (30s 的 1/3) 检查一次
    loop 只要业务还在跑
        Watchdog->>Redis: 检查锁还在不在，在就把超时重新续回 30 秒
        Redis-->>Watchdog: 续期成功
    end

    App->>Redis: 业务做完，执行 unlock()
    App->>Watchdog: 停止后台定时器
```

* **初始给 30 秒**：只要线程还在执行，后台每隔 10 秒（$30/3$）自动续回 30 秒。
* **宕机兜底**：如果服务器突发断电宕机，后台任务消失，30 秒后锁自动失效，绝不死锁。

### 3.2 【最容易踩的坑】什么时候看门狗会失效？

只要你在代码里**手动传了超时时间 `leaseTime`**，看门狗就会被彻底关闭！

```java
// 踩坑示范：一旦传了大于 0 的数值，看门狗彻底罢工！到点直接硬删锁！
lock.lock(10, TimeUnit.SECONDS); 
lock.tryLock(3, 10, TimeUnit.SECONDS);

// 正确姿势：想用看门狗就别传超时时间，或者传 -1
lock.lock(); 
lock.tryLock(3, -1, TimeUnit.SECONDS);
```

---

## 4. 实际项目中怎么用？（两种最常用的姿势）

### 姿势一：原生 tryLock（适合轻量防重与定时任务）

#### 场景 A：接口防用户连击提交订单

```java
@Service
public class OrderService {

    @Autowired
    private RedissonClient redissonClient;

    public String submitOrder(String userId, OrderDTO orderDTO) {
        String lockKey = "lock:order:submit:user:" + userId;
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 抢不到立刻放弃，不排队
            // leaseTime = 5 秒: 防重复点击不需要太久，5 秒足够
            boolean acquired = lock.tryLock(0, 5, TimeUnit.SECONDS);
            if (!acquired) {
                return "请勿重复点击，正在处理中";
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

#### 场景 B：集群定时任务防多台机器重复跑

```java
@Component
public class DailyJob {

    @Autowired
    private RedissonClient redissonClient;

    @Scheduled(cron = "0 0 2 * * ?")
    public void runJob() {
        RLock lock = redissonClient.getLock("job:lock:daily:settlement");

        try {
            // waitTime = 0: 抢不到直接跳过，绝不排队
            // leaseTime = 30 分钟: 设置合理上限防死锁
            if (lock.tryLock(0, 30, TimeUnit.MINUTES)) {
                try {
                    doHeavyJob();
                } finally {
                    lock.unlock();
                }
            } else {
                // 其他机器已经在跑了，自己直接退出
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
```

---

### 姿势二：优雅消灭模板代码（封装通用锁工具）

在实际团队开发中，每次手写 8 行 `try-finally` 既啰嗦又容易漏掉 `unlock`。可以封装一个函数式小工具：

```java
@Component
public class RedisLockTemplate {

    @Autowired
    private RedissonClient redissonClient;

    /**
     * 自动加锁并执行业务，执行完自动安全释放
     */
    public <T> T execute(String lockKey, long waitTime, TimeUnit unit, Supplier<T> supplier) {
        RLock lock = redissonClient.getLock(lockKey);
        boolean locked = false;
        try {
            // leaseTime 传 -1，默认开启看门狗自动续期
            locked = lock.tryLock(waitTime, -1, unit);
            if (!locked) {
                throw new RuntimeException("系统繁忙，获取锁失败");
            }
            return supplier.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RuntimeException("加锁被中断", e);
        } finally {
            if (locked && lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

业务调用变得极其清爽：

```java
@Autowired
private RedisLockTemplate lockTemplate;

public void reduceStock(Long skuId, int count) {
    String lockKey = "lock:sku:stock:" + skuId;
    
    // 一行搞定加锁、业务执行、自动释放
    lockTemplate.execute(lockKey, 3, TimeUnit.SECONDS, () -> {
        return doDeductStock(skuId, count);
    });
}
```

---

## 5. 最容易被坑的 2 个真实生产问题

### 坑 1：锁在事务提交前就释放了（最经典的超卖事故）

这是很多老手也会阴沟翻船的经典 BUG：

```java
// 错误示范！
@Transactional
public void deductStock(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 查库存、减库存
    } finally {
        lock.unlock(); // 锁在这里释放了！
    }
    // 但此时方法还没走完，Spring 的事务还没有 COMMIT！
}
```

* **事故经过**：
  1. 线程 A 锁解开了。
  2. 此时线程 A 的数据库事务**还没提交**！
  3. 线程 B 瞬间拿到锁冲了进来，查数据库，读到的**依然是线程 A 还没提交的旧库存**！
  4. 两人重复扣减，超卖产生。

* **解决方案（外锁内事务）**：
  加锁的范围必须放在事务的**最外层**，确保数据库事务彻底 `commit` 之后，再去解开分布式锁。

```java
// 正确姿势：锁在外层，事务在内层
public void safeDeduct(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 在锁内调用带 @Transactional 的方法，或者用 TransactionTemplate
        transactionTemplate.execute(status -> {
            doDeductInDb(skuId);
            return null;
        }); // 事务在这里已经彻底完成 commit 了
    } finally {
        lock.unlock(); // 再释放锁，万无一失
    }
}
```

---

### 坑 2：Redis 主从切换丢锁，怎么办？

很多面试和技术方案评审都会问：
> “Redis 主从同步是异步的。主节点刚加上锁，还没同步给从节点就挂了；从节点升级为新主节点，上面根本没有这把锁，并发又冲进来了，怎么办？”

* **有人说用 Redlock 算法？**
  * 现实真相：**国内互联网大厂基本不用 Redlock**。它需要至少 5 个独立的 Redis 主节点，运维复杂度暴增，且无法解决网络延迟和 GC 暂停带来的问题，性价比极低。
* **真实项目的最优解法**：
  * **承认 Redis 锁并非 100% 绝对强一致**，它用来抵挡 99.99% 的高频并发冲撞。
  * 剩下 0.01% 的主从切换极端情况，**必须由数据库通过唯一索引或带有条件的 SQL 语句做终极底线拦截**：

```sql
-- 扣减库存必须带上 available_stock >= 1
UPDATE sku_stock 
SET available_stock = available_stock - 1 
WHERE sku_id = 10086 AND available_stock >= 1;
```

只要受影响行数为 0，说明库存没了，直接回滚报错。**分布式锁做高速拦截，数据库做底线防线**，这才是工业界最扎实的闭环方案。

---

## 6. 快速备忘清单

- [ ] 加锁命令用 `SET key uuid NX PX 10000`，绝对不分两步写。
- [ ] 释放锁必须用 Lua 脚本比对 uuid，绝不直接 `DEL`。
- [ ] Key 命名必须精确到最小冲突粒度（`前缀 + 资源ID`），严禁大范围粗粒度锁。
- [ ] 用 Redisson 看门狗时，千万别手动传 `leaseTime` 参数，否则自动续期失效。
- [ ] 检查代码：必须保证“锁在外层，事务在内层”，防止事务未提交锁先被释放。
- [ ] 涉及资产与核心库存：数据库 SQL 必须带 `where stock >= 1` 兜底。

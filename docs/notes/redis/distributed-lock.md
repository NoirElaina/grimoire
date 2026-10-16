---
title: Redis 分布式锁
sidebarTitle: 分布式锁
---

# Redis 分布式锁

在单机应用里，用 Java 自带的 `synchronized` 或 `ReentrantLock` 就能锁住并发线程。但现代项目基本都是多台机器集群部署，请求打到不同的服务器上，Java 内存锁就管不着别的机器了。

分布式锁的目的很纯粹：**跨多台机器控制并发，保证同一个资源在同一时刻只有一个人能操作。**

---

## 1. 什么时候用？什么时候绝不能用？

在写代码之前，先分清场景，乱加锁容易导致系统并发性能暴跌。

### 1.1 适合使用的场景
* **接口防重复提交**：用户快速连击、网络抖动重试导致短时间内发起多次重复请求（如重复创建订单、重复点赞）。
* **定时任务集群防重**：多台机器部署了相同的定时任务（如每天凌晨跑对账），用锁保证全集群只有 1 台机器跑，其余机器跳过。
* **热点缓存重建防击穿**：热点商品缓存失效瞬间，只允许 1 个请求去数据库查数据并回填缓存，其他人等待，避免数据库被瞬间打死。
* **轻量级临界资源互斥**：如优惠券抢兑、活动名额抢占。

### 1.2 绝不适合使用的场景（注意与避坑）
* **【绝对不适合】耗时极长的事务或批处理**：如大批量 Excel 导入、几万条数据的数据迁移。长时间持锁会导致其他请求全部阻塞超时，连接池被打爆。
* **【绝对不适合】核心资金转账的最终一致性**：跨服务跨行转账，网络随时可能断开，绝不能单靠一个 Redis 锁来担保钱不出错，必须使用可靠消息队列、Saga 或 TCC 分布式事务。
* **【注意：分布式锁与接口幂等不是一回事】**：
  * **分布式锁**解决的是**“同一时间并发进入”**的问题；
  * **幂等**解决的是**“先后多次重复执行结果一致”**的问题。
  * 例如：用户连续点了两次提交，锁能拦住第 2 次并发；但如果第 1 次已经执行完毕释放了锁，用户 5 秒后又点了一次，锁依然能加上！因此防重复必须配合**数据库唯一索引**或**业务防重 Token**。

---

## 2. 基础加锁命令：正确姿势与三大致命错误

### 2.1 正确的原子加锁命令

加锁最核心的命令就这一行：

```bash
SET lock:order:10086 "随机UUID" NX PX 10000
```

* **`lock:order:10086`**：锁的名字，锁哪个资源就填谁（如某个商品 SKU、某个订单号）。
* **`"随机UUID"`**：钥匙的标记。每次加锁必须生成一个全系统唯一的随机值（如 `UUID.randomUUID().toString()`），**用来证明“这把锁是我加的”**。
* **`NX`**：Not Exist，只有这个 key 不存在时才写入。如果别人已经加锁了，命令返回 nil（加锁失败）。
* **`PX 10000`**：设置 10000 毫秒（10 秒）后自动删除。防止程序突然死机崩溃，锁永远不释放导致死锁。

---

### 2.2 常见错误写法与后果分析

#### 【错误写法 1：致命死锁】分两步先 SETNX 再 EXPIRE

```bash
# 错误写法！
SETNX lock:order:10086 "uuid"
EXPIRE lock:order:10086 10
```

* **为什么错**：这两条命令不是原子的。
* **严重后果**：如果刚执行完第一条命令，服务器突然断电、进程被 kill 或网络断开，第二条 `EXPIRE` 没来得及执行。这个 key 就会在 Redis 里**永久存在**，导致之后全平台所有人再也拿不到这把锁，业务永久卡死。

#### 【错误写法 2：误删别人锁】Value 填固定常量（如写死 "1"）

```bash
# 错误写法！
SET lock:order:10086 "1" NX PX 10000
```

* **为什么错**：大家存的都是 "1"，根本分不清谁是谁的锁。
* **严重后果**：线程 A 业务超时，锁被 Redis 自动删除了；线程 B 加上了锁；此时线程 A 执行完毕去删除锁，一查发现大家都是 "1"，直接把线程 B 的锁给删了。

#### 【错误写法 3：裸奔不设超时时间】

```bash
# 错误写法！
SET lock:order:10086 "uuid" NX
```

* **严重后果**：只要加锁的机器在释放前崩溃、宕机、或者执行代码抛异常导致没走 finally，锁将永远无法释放。

---

## 3. 释放锁的机制：正确做法与错误反例

### 3.1 正确做法：必须用 Lua 脚本原子校验并删除

释放锁不是直接 `DEL`，必须包含两步逻辑：
1. 检查 Redis 里的值是不是我加锁时存的那个 UUID。
2. 是才执行删除；不是说明锁已经被别人拿走了，绝不能删。

因为涉及**“先检查、再删除”**两步操作，必须打包成一段 Lua 脚本发给 Redis 原子执行：

```lua
-- KEYS[1] 是锁的名字 (如 lock:order:10086)
-- ARGV[1] 是当前线程当初存的唯一 UUID
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
```

---

### 3.2 常见错误写法与避坑

#### 【错误写法 1：直接调用 DEL】

```bash
# 错误写法！
DEL lock:order:10086
```

* **问题时序图**：

```mermaid
sequenceDiagram
    autonumber
    participant A as 线程 A
    participant Redis as Redis
    participant B as 线程 B

    A->>Redis: 加锁成功 (TTL = 10 秒)
    Note over A: 线程 A 业务很卡，耗时 12 秒
    Note over Redis: 10 秒到了，Redis 自动把锁删了
    B->>Redis: 线程 B 跑来加锁，加锁成功！
    A->>Redis: 线程 A 终于跑完，直接执行 DEL 锁
    Note over Redis: 线程 A 把线程 B 正在用的锁给删掉了！
    Note over B: 线程 B 的临界区被破坏，并发冲撞！
```

#### 【错误写法 2：在 Java 代码里先 get 再 del】

```java
// 错误写法！不是原子的！
String currentValue = redisTemplate.opsForValue().get(lockKey);
if (myUuid.equals(currentValue)) {
    // 恰好在这一瞬间，锁超时失效，别的线程加了锁！
    redisTemplate.delete(lockKey); // 依然会误删别人的锁！
}
```

#### 【注意：Java finally 里调用 unlock 报 IllegalMonitorStateException】

在用 Redisson 时，常看到日志报错：`IllegalMonitorStateException: attempt to unlock lock, not locked by current thread`。

* **为什么会报这个错**：
  1. 当前线程加锁超时失败了（没拿到锁），结果在 `finally` 块里依然盲目调用了 `lock.unlock()`。
  2. 或者业务执行太久，锁早就超时被删了，当前线程已经不是持锁者，再去 unlock 就会报错。
* **正确防范姿势**：
  在 `finally` 块里，**必须先判断是不是当前线程持有的锁**：
  ```java
  finally {
      if (lock.isHeldByCurrentThread()) {
          lock.unlock();
      }
  }
  ```

---

## 4. 锁的 Key 怎么起？（防止锁太大或锁太小）

实际项目中，Key 的粒度设计直接决定系统的并发上限：
* **锁太粗**：直接写 `lock:order` 或 `lock:stock`。结果只要有一个人下单，全平台所有用户都在排队，系统吞吐瞬间跌为 0。
* **锁太细或没锁对**：锁了非唯一标识，该拦的冲突没拦住。

**命名铁律**：**`业务前缀:模块:最小冲突资源唯一ID`**

| 业务场景 | 推荐 Key 格式 | 说明 |
| :--- | :--- | :--- |
| **商品扣库存** | `lock:sku:stock:10086` | **只锁具体商品 SKU**，买 iPhone 的和买 iPad 的互不干扰 |
| **用户防连击** | `lock:order:submit:user:888` | **只锁单个用户**，一个人连击不影响其他人下单 |
| **第三方支付回调** | `lock:pay:callback:sn:20261016001` | **只锁具体支付流水号**，防止微信/支付宝重复回调并发处理 |
| **整点定时任务抢占** | `job:lock:daily:settlement:20261016` | **带上任务名与日期**，保证当天跑批只在集群里跑一次 |

---

## 5. Redisson 与看门狗（自动续期机制）

自己手写 `SET NX PX` 适合简单防重，但在复杂业务里会遇到两个大麻烦：
1. **业务执行时间不固定**：设 5 秒怕偶发卡顿锁飞了，设 1 小时万一机器挂了其他人要干等 1 小时。
2. **不可重入**：同一个线程在递归调用或内部嵌套方法里再次加锁时，自己把自己卡死。

Redisson 帮我们把这些脏活全封装好了。

### 5.1 看门狗怎么跑的？

看门狗（Watchdog）的思路是：**“先给 30 秒，只要你的线程还在正常跑，后台定时器每隔 10 秒就把锁重新续满到 30 秒；跑完了正常解开，程序宕机死机 30 秒后锁自动消失。”**

```mermaid
sequenceDiagram
    autonumber
    participant App as 业务线程
    participant Watchdog as Redisson 看门狗 (后台定时器)
    participant Redis as Redis 服务端

    App->>Redis: 加锁成功 (默认初始超时 = 30 秒)
    App->>Watchdog: 启动后台定时任务
    
    Note over Watchdog: 每隔 10 秒 (30s 的 1/3) 检查一次
    loop 只要业务还在执行
        Watchdog->>Redis: 发送续期脚本：如果是我持有的锁，重新设为 30 秒
        Redis-->>Watchdog: 续期成功
    end

    App->>Redis: 业务执行完毕，调用 unlock() 释放锁
    App->>Watchdog: 停止后台定时任务
```

### 5.2 【最容易踩的坑】什么时候看门狗会彻底失效？

很多开发者用 Redisson 发现*“锁还是提前过期了”*，99% 是因为代码里**手动传了具体的超时时间**！

```java
// 错误示范：只要传了大于 0 的 leaseTime，看门狗彻底关闭！到点直接硬删锁！
lock.lock(10, TimeUnit.SECONDS); 
lock.tryLock(3, 10, TimeUnit.SECONDS);
```

> **核心细节**：**只有在不传 leaseTime、或者显式传 `-1` 时，Redisson 才会启动看门狗自动续期！**

#### 正确写法对比表：

| 方法调用 | 看门狗是否工作 | 适用场景 |
| :--- | :--- | :--- |
| `lock.lock()` | **开启自动续期** | 核心业务，执行时间不固定，必须一直锁到完成 |
| `lock.tryLock(3, -1, TimeUnit.SECONDS)` | **开启自动续期** | 最多等 3 秒拿锁，拿到后看门狗负责自动续期 |
| `lock.tryLock(0, 5, TimeUnit.SECONDS)` | **关闭（硬超时 5 秒）** | 接口防刷、防重复点击等轻量场景，不需要续期 |

---

## 6. 实际项目中怎么用？（3 种常用工程范式）

### 姿势一：原生 tryLock（适合轻量防重与定时任务）

#### 场景 A：接口防用户连击下单

```java
@Service
public class OrderService {

    @Autowired
    private RedissonClient redissonClient;

    public String submitOrder(String userId, OrderDTO orderDTO) {
        String lockKey = "lock:order:submit:user:" + userId;
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 抢不到立刻放弃，不排队、不等待
            // leaseTime = 5 秒: 防重复点击设 5 秒足够了
            boolean acquired = lock.tryLock(0, 5, TimeUnit.SECONDS);
            if (!acquired) {
                return "请勿重复点击，订单正在处理中";
            }

            return doSubmit(orderDTO);

        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "系统繁忙";
        } finally {
            // 注意：必须判断是不是当前线程持有的锁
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
public class DailySettlementJob {

    @Autowired
    private RedissonClient redissonClient;

    // 每天凌晨 2 点执行
    @Scheduled(cron = "0 0 2 * * ?")
    public void runJob() {
        String lockKey = "job:lock:daily:settlement";
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0: 抢不到直接跳过，绝不排队
            // leaseTime = 30 分钟: 设置合理上限防死锁
            boolean isLeader = lock.tryLock(0, 30, TimeUnit.MINUTES);
            if (!isLeader) {
                log.info("其他机器已经在跑该任务了，当前机器跳过");
                return;
            }

            log.info("抢锁成功，开始跑批...");
            executeJob();

        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

---

### 姿势二：优雅消灭模板代码（封装通用锁模板工具）

每次手动写 8 行 `try-finally` 既啰嗦又容易漏掉判断，可以封装一个函数式小工具：

```java
@Component
public class RedisLockTemplate {

    @Autowired
    private RedissonClient redissonClient;

    /**
     * 自动加锁执行业务，执行完毕自动安全释放
     * 
     * @param lockKey 锁的名字
     * @param waitTime 最长等待拿锁时间
     * @param unit 时间单位
     * @param supplier 要执行的业务逻辑
     */
    public <T> T execute(String lockKey, long waitTime, TimeUnit unit, Supplier<T> supplier) {
        RLock lock = redissonClient.getLock(lockKey);
        boolean locked = false;
        try {
            // leaseTime 传 -1，默认启用看门狗自动续期
            locked = lock.tryLock(waitTime, -1, unit);
            if (!locked) {
                throw new RuntimeException("系统繁忙，请稍后重试");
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

业务调用变得干净利落：

```java
@Autowired
private RedisLockTemplate lockTemplate;

public void reduceStock(Long skuId, int count) {
    String lockKey = "lock:sku:stock:" + skuId;
    
    // 一行代码搞定：加锁 -> 自动续期 -> 执行业务 -> 自动释放
    lockTemplate.execute(lockKey, 3, TimeUnit.SECONDS, () -> {
        return doDeductStock(skuId, count);
    });
}
```

---

## 7. 最容易被坑的 3 个真实生产大坑

### 坑 1：锁在事务提交前就释放了（最经典的超卖事故）

这是很多开发人员经常踩中的隐蔽 BUG：

```java
// 错误写法！锁先解开了，事务还没提交！
@Transactional
public void deductStock(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 1. 查库存、改库存
    } finally {
        lock.unlock(); // 2. 锁在这里解开了！
    }
    // 3. 但方法还没退出，Spring 的 @Transactional 事务还没有 COMMIT！
}
```

* **事故时序**：
  1. 线程 A 执行完毕把锁解开了。
  2. 此时线程 A 的数据库事务**还没提交**！
  3. 线程 B 瞬间拿到锁冲了进来，查数据库，读到的**依然是线程 A 还没提交的旧库存**！
  4. 两人扣了同一份库存，超卖产生。

* **正确做法（外锁内事务原则）**：
  加锁的范围必须放在事务的**最外层**，确保数据库事务彻底 `commit` 之后，再去解开分布式锁。

```java
// 正确姿势：锁在外层，事务在内层
public void safeDeduct(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 在锁的保护下，调用开启事务的方法，或用 TransactionTemplate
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

面试和技术方案评审的高频考题：
> “Redis 主从同步是异步的。主节点刚拿到锁，还没同步给从节点就挂了；从节点升级为新主节点，上面根本没有这把锁，其他并发又冲进来了，怎么办？”

* **有人提用 Redlock 算法？**
  * **现实真相**：**国内互联网大厂基本不用 Redlock**。它需要维护 5 个完全独立的单节点实例，运维极其繁琐，且对系统时钟要求极高，收益与成本完全不成正比。
* **实际生产的最优解**：
  * **承认 Redis 锁不是 100% 绝对强一致的防线**，它负责拦截 99.99% 的高并发冲撞。
  * 剩下 0.01% 的主从切换极端情况，**必须由数据库通过带有条件的 SQL 语句做最终底线兜底**：

```sql
-- 减库存时必须加上 available_stock >= 扣减数量
UPDATE sku_stock 
SET available_stock = available_stock - 1 
WHERE sku_id = 10086 AND available_stock >= 1;
```

只要受影响行数为 0，说明库存不足，直接回滚报错。**分布式锁做高速拦截，数据库做底线防线**，两者配合才算真正的高可用。

---

### 坑 3：在锁里做耗时慢操作导致锁等待堆积

* **错误现象**：在获取分布式锁之后，代码里去调耗时很长的第三方 HTTP 接口、发邮件、或者执行一条全表扫描的复杂 SQL。
* **严重后果**：一个请求持锁 3~5 秒，后续并发请求全部堵在 Redis 连接池里等待，迅速耗尽 Tomcat 线程池，导致整个微服务所有接口不可用。
* **规矩**：**临界区内只做纯粹的内存校验与核心更新，任何慢查询、RPC 调用尽量移到加锁之前或释放锁之后异步处理。**

---

## 8. 核心检查清单（上线前 Code Review）

- [ ] **命令原子性**：加锁必须是一体化的 `SET key uuid NX PX 10000`，绝不分步。
- [ ] **UUID 防误删**：释放锁必须使用 Lua 脚本比对 uuid，绝不直接调用 `DEL`。
- [ ] **Key 粒度适中**：命名遵循 `业务前缀:资源ID`，绝不加全局粗粒度大锁。
- [ ] **看门狗不失效**：核心业务若需要自动续期，参数中**绝对不传具体的 leaseTime**。
- [ ] **外锁内事务**：涉及数据库操作时，确保锁在事务外层，严防事务未提交先释放锁。
- [ ] **安全释放**：`finally` 块里必须先判断 `lock.isHeldByCurrentThread()` 再调用 `unlock()`。
- [ ] **数据库兜底**：核心库存与金额扣减，数据库 SQL 必须自带 `where stock >= 1` 兜底。

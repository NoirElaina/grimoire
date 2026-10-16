---
title: Redis 分布式锁
sidebarTitle: 分布式锁
---

# Redis 分布式锁

在单机应用里，用 Java 自带的 `synchronized` 或 `ReentrantLock` 就能锁住多线程。但现在服务都是多台机器集群部署，请求分散在不同的服务器上，Java 内存锁就管不着别的机器了。

分布式锁的目的很简单：**让多台机器上的同一个业务，同一时间只有一个人能执行，其他人要么等着，要么直接返回失败。**

---

## 1. 搞懂最基本的加锁和解锁

### 1.1 正确的加锁姿势

加锁最核心的命令就一行：

```bash
SET lock:order:10086 "随机UUID" NX PX 10000
```

* **`lock:order:10086`**：锁的名字，锁哪个资源就填谁（比如某个订单、某个用户、某个商品）。
* **`"随机UUID"`**：钥匙的标记。必须每人生成一个唯一的随机数（比如 UUID），**用来证明“这把锁是我加的”**。
* **`NX`**：只有 key 不存在时才写入。如果别人已经加锁了，命令返回失败。
* **`PX 10000`**：10 秒后自动删除。防止你的程序突然死机崩溃，锁永远不释放导致死锁。

> **千万不要分两步写**（先 `SETNX` 再 `EXPIRE`）：如果刚执行完第一步服务器突然断电，过期时间没设成功，锁就永远死在 Redis 里了。

### 1.2 为什么解锁必须用 Lua 脚本？

释放锁不是直接 `DEL lock:order:10086`，因为直接删除会发生**误删别人的锁**：

1. 线程 A 拿到锁，设置了 10 秒超时。
2. 线程 A 业务太慢（比如调外部接口花了 12 秒），10 秒一到，Redis 自动把锁删了。
3. 线程 B 跑过来加锁成功。
4. 这时线程 A 终于跑完了，执行 `DEL`，**结果把线程 B 刚加的锁给删掉了**！

为了安全释放，必须先检查：**“当前锁里的值是不是我当初存的 UUID？是才删，不是不删”**。

这两步必须放在一个 Lua 脚本里发给 Redis 执行，保证原子性：

```lua
-- 如果值匹配，说明是自己加的锁，执行删除；否则返回 0
if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
else
    return 0
end
```

---

## 2. 为什么实际项目都用 Redisson？

自己手写 `SET NX PX` + Lua 脚本，虽然原理简单，但实际写业务时会遇到三个很恶心的问题：

1. **不可重入**：如果方法 A 拿了锁，调方法 B 时方法 B 也想拿这把锁，自己就把自己卡死了。
2. **锁提前过期了怎么办？** 业务偶尔卡顿超时，锁被 Redis 删了，后面的并发直接冲进来。
3. **加锁等待太麻烦**：如果没抢到锁，只能写个 `while` 循环不断去查 Redis，非常浪费 CPU 和网络。

---

## 3. Redisson 看门狗（Watchdog）：自动续期机制

### 3.1 为什么需要看门狗？

在分布式环境下，锁的超时时间极难把控：
* **设太短**：万一网络卡一下或业务稍微复杂点，锁提前过期被 Redis 删了，其他线程趁虚而入，并发混乱。
* **设太长**：如果某台服务器突然断电宕机，其他机器就得硬生生等几十分钟才能拿到锁。

看门狗机制的思路非常巧妙：**“预先给个合理的初始时间（默认 30 秒），只要你的线程还在正常跑，后台定时任务就定期去把锁的寿命重新加满；一旦程序崩溃宕机，后台任务消失，30 秒后锁自动释放。”**

### 3.2 看门狗怎么工作的？

```mermaid
sequenceDiagram
    autonumber
    participant App as 业务线程
    participant Watchdog as Redisson 看门狗 (后台定时器)
    participant Redis as Redis 服务端

    App->>Redis: 加锁成功 (默认初始 TTL = 30 秒)
    App->>Watchdog: 启动后台定时任务
    
    Note over Watchdog: 每隔 10 秒 (30s 的 1/3) 检查一次
    loop 只要业务还在执行
        Watchdog->>Redis: 发送续期脚本：检查如果是我的锁，重置 TTL 为 30 秒
        Redis-->>Watchdog: 续期成功
    end

    App->>Redis: 业务执行完毕，调用 unlock() 释放锁
    App->>Watchdog: 停止后台定时任务
```

1. **初始时间**：加锁成功后，默认在 Redis 里设置 `30 秒` 的过期时间。
2. **续期间隔**：看门狗每隔 `10 秒`（即超时时间的 $1/3$）向 Redis 发送一段 Lua 脚本，检查只要锁还是当前线程持有的，就把 TTL 重新刷新为 30 秒。
3. **防死锁保障**：如果服务器突发断电、物理宕机或者进程被 `kill -9`，看门狗后台任务自然停止，Redis 里的锁在最多 30 秒后由于租约自然到期消失，不会引发死锁。

### 3.3 【最容易踩的坑】看门狗什么时候会失效？

很多初学者用 Redisson 时发现*“锁还是提前过期了”*，99% 是因为写了下面这种代码：

```java
// 错误示范：手动传了具体的超时时间 (leaseTime)
lock.lock(10, TimeUnit.SECONDS); 
// 或者
lock.tryLock(3, 10, TimeUnit.SECONDS);
```

> **致命细节**：**一旦你在参数里显式传入了大于 0 的 `leaseTime`（比如 10 秒），Redisson 就会彻底关闭看门狗机制！** 到点直接硬性删除锁，不再进行任何续期。

#### 正确写法对比：

| 写法 | 是否开启看门狗 | 适用场景 |
| :--- | :--- | :--- |
| `lock.lock()` | **开启** | 执行时间不固定的核心业务 |
| `lock.tryLock(waitTime, -1, TimeUnit.SECONDS)` | **开启**（`leaseTime` 传 -1） | 需要等待锁、但业务耗时不固定的场景 |
| `lock.tryLock(0, 10, TimeUnit.SECONDS)` | **关闭**（固定 10 秒超时） | 接口防刷、防重复点击等轻量场景 |

---

## 4. 实际项目中怎么用？（最常用的 2 个场景）

### 场景一：接口防重复点击（防重提交）

用户在页面快速双击“提交订单”，或者手机弱网自动重试，会导致后端瞬间收到两条一模一样的请求。

#### 做法：直接用 Redisson 的 tryLock 快速拦截

```java
@Service
public class OrderService {

    @Autowired
    private RedissonClient redissonClient;

    public String submitOrder(String userId, OrderDTO orderDTO) {
        // 1. 锁粒度：按“用户ID + 请求防重Token”定义锁 key
        String lockKey = "lock:order:submit:" + userId + ":" + orderDTO.getRequestToken();
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // 参数含义：
            // waitTime = 0: 抢不到立刻返回 false，不排队、不等待
            // leaseTime = 10 秒: 最多锁 10 秒，10 秒后自动释放（足够防重复了）
            boolean acquired = lock.tryLock(0, 10, TimeUnit.SECONDS);
            
            if (!acquired) {
                // 拿不到锁说明前一个请求正在处理中
                return "请勿重复点击，订单正在处理中";
            }

            // 2. 正常业务逻辑：扣减库存、落单
            return doCreateOrder(orderDTO);

        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "系统繁忙";
        } finally {
            // 3. 记得只释放当前线程持有的锁
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

---

### 场景二：定时任务防多台机器重复执行

项目部署了 3 台机器，代码里配了 `@Scheduled(cron = "0 0 2 * * ?")` 每天凌晨 2 点跑批。由于每台机器都会到点触发，如果不加锁，3 台机器就会同时执行一遍。

#### 做法：无等待抢占，抢到的机器执行，没抢到的直接跳过

```java
@Component
public class DailySettlementJob {

    private static final Logger log = LoggerFactory.getLogger(DailySettlementJob.class);

    @Autowired
    private RedissonClient redissonClient;

    // 每天凌晨 2 点执行
    @Scheduled(cron = "0 0 2 * * ?")
    public void runJob() {
        String lockKey = "job:daily:settlement";
        RLock lock = redissonClient.getLock(lockKey);

        try {
            // waitTime = 0：尝试抢锁，抢不到直接返回 false，不排队
            // leaseTime = 30 分钟：防止执行太久，最长锁 30 分钟
            boolean isLeader = lock.tryLock(0, 30, TimeUnit.MINUTES);
            
            if (!isLeader) {
                log.info("其他机器已经在跑这个定时任务了，当前机器直接跳过");
                return;
            }

            log.info("抢锁成功，开始跑批...");
            executeHeavyTask();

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

## 5. 实际开发中最容易踩的 2 个大坑

### 坑 1：锁在事务提交前就释放了（严重超卖）

这是面试和实际生产中最常爆雷的坑：

```java
// 错误写法！
@Transactional
public void deductStock(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 查库存、改库存
    } finally {
        lock.unlock(); // 锁在这里释放了！
    }
    // 但此时方法还没走完，Spring 的事务还没有 COMMIT！
}
```

**为什么会出事故？**
1. 线程 A 把锁解开了。
2. 此时线程 A 的数据库事务**还没提交**！
3. 线程 B 瞬间拿到锁冲了进来，查数据库，读到的**依然是线程 A 还没提交的旧库存**！
4. 两个人扣了同一份库存，超卖产生。

**正确解法：**
把加锁的范围放到事务的外层，保证**事务提交完成之后，再去解开锁**。

```java
// 正确做法：锁在外层，事务在内层
public void safeDeduct(Long skuId) {
    RLock lock = redissonClient.getLock("lock:" + skuId);
    lock.lock();
    try {
        // 在锁的保护下，调用开启事务的方法
        // 或者使用 TransactionTemplate 编程式事务
        transactionTemplate.execute(status -> {
            doDeductInDb(skuId);
            return null;
        }); // 事务在这里已经彻底 commit 了
    } finally {
        lock.unlock(); // 再释放锁，万无一失
    }
}
```

---

### 坑 2：以为加了分布式锁就万事大吉，数据库不做兜底

很多人以为加了分布式锁，数据库就可以随便写 `update stock = 0` 了。

千万别这么做！因为：
* Redis 可能会主从切换（主节点刚拿到锁还没来得及同步给从节点就挂了，从节点变成新主节点，别人又能拿到同一把锁）。
* 极端网络抖动或长时间 GC 停顿，锁也可能被动失效。

**生产军规**：
分布式锁是第一道防线，用来挡住绝大部分并发并发冲撞。
但涉及钱和核心库存，**数据库更新语句必须自带条件兜底（乐观锁 / 条件更新）**：

```sql
-- 减库存时必须加上 available_stock >= 扣减数量
UPDATE goods_stock 
SET available_stock = available_stock - 1 
WHERE sku_id = 10086 AND available_stock >= 1;
```

只要受影响行数为 0，就说明库存扣完了，直接回滚报错。这才是最终兜底的保险。

---

## 6. 快速备忘清单

- [ ] 加锁命令用 `SET key uuid NX PX 10000`，绝不分两步。
- [ ] 解锁必须用 Lua 脚本，先比对 uuid 再删除。
- [ ] 实际业务优先用 Redisson，别自己手写造轮子。
- [ ] 排查锁失效：先看是不是事务还没提交锁就释放了（外锁内事务）。
- [ ] 核心资产防超卖：数据库 SQL 必须带 `where stock >= 1` 兜底。

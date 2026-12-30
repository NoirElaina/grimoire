---
title: Redis 与 MySQL 缓存一致性
sidebarTitle: 缓存一致性
---

# Redis 与 MySQL 缓存一致性

只要系统同时存在数据库和缓存两份数据，就天然存在一致性窗口。工程上不是去幻想“零延迟绝对强一致”，而是根据业务容忍度，选出**风险可控、故障可补偿**的同步方案。

## 1. 标准读路径与代码骨架

<NoteFlow :steps="[
  { title: '先查 Redis', desc: '命中 __NULL__ 标记直接返回空；命中正常 JSON 则反序列化返回。' },
  { title: '未命中则回源 MySQL', desc: '按主键查询数据库最新记录。' },
  { title: '按结果回填 Redis', desc: '查到则写缓存并加随机抖动 TTL；查不到则写短 TTL 空值标记防穿透。' }
]" />

```java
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

## 2. 写路径：为什么必须在事务 `afterCommit` 后删缓存

在 Spring 声明式事务里，推荐借助 `TransactionSynchronizationManager` 注册事务同步回调，把删除缓存的动作严格推迟到数据库真正提交之后：

```java
@Transactional(rollbackFor = Exception.class)
public void updateProduct(UpdateProductCommand command) {
    productMapper.updateById(command.toEntity());

    // TransactionSynchronizationManager 通过 ThreadLocal 维护当前事务的同步钩子列表
    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            stringRedisTemplate.delete(RedisKeys.productDetail(command.productId()));
        }
    });
}
```

**如果直接在事务里删缓存，会发生什么并发事故？**

<NoteFlow :steps="[
  { title: '写线程开启事务并更新 MySQL', desc: '此时新值尚未 COMMIT，其他事务在 RR/RC 隔离级别下仍只能读到旧值。' },
  { title: '写线程提前删除了 Redis 缓存', desc: '缓存变空，但事务还没提交。' },
  { title: '并发读线程进来未命中缓存', desc: '读线程立刻回源 MySQL，读到的仍是未提交前的旧数据，并把旧数据回填进 Redis。' },
  { title: '写线程提交事务', desc: 'MySQL 变成了新数据，但 Redis 里被刚回填的旧数据牢牢占着，直到 TTL 过期。' }
]" />

此外，如果事务在删缓存之后发生异常回滚，提前删缓存还会导致“数据库没改、缓存白删”。把删除放到 `afterCommit()` 里能彻底消掉这两类问题——但也要诚实面对它的边界：`afterCommit()` 是在数据库事务提交之后执行的，**如果此时网络抖动或 Redis 临时不可用，删除失败了并不会回滚数据库事务**。

## 3. 删除缓存失败怎么兜底

按业务对脏数据的容忍度，分两档处理：

### 档位 A：允许短暂不一致（普通资料、展示类详情）
给缓存设置合理的较短 TTL，删缓存失败时打告警日志，依靠 TTL 到期自动自愈。

### 档位 B：不允许默默丢失失效事件（Outbox 事务发件箱）
把“更新业务表”和“记录一条待删缓存任务”放进**同一个本地数据库事务**里，靠事务原子性保证不丢任务，后台异步消费重试直到删成功：

```sql
create table cache_invalidation_outbox (
    id bigint primary key auto_increment,
    event_type varchar(64) not null,
    cache_key varchar(255) not null,
    status varchar(32) not null,
    retry_count int not null default 0,
    created_at datetime not null,
    updated_at datetime not null
);
```

<NoteFlow :steps="[
  { title: '同一 MySQL 事务内双写', desc: '更新业务表 + 向 cache_invalidation_outbox 插入一条 PENDING 记录。' },
  { title: '数据库事务提交', desc: '只要业务改成功，失效任务就一定持久化落盘。' },
  { title: '异步任务扫表并删 Redis', desc: '执行 delete(cache_key)，成功后将 outbox 状态标为 DONE；失败则按退避策略重试并告警。' }
]" />

## 4. 延迟双删：能做什么，不能做什么

延迟双删的做法是在更新库前后删一次缓存，等 `afterCommit` 后再延时（如 500ms）补删一次：

```java
@Transactional(rollbackFor = Exception.class)
public void updateProduct(UpdateProductCommand command) {
    String key = RedisKeys.productDetail(command.productId());
    stringRedisTemplate.delete(key);

    productMapper.updateById(command.toEntity());

    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            stringRedisTemplate.delete(key);
            cacheInvalidationExecutor.schedule(
                () -> stringRedisTemplate.delete(key), 500, TimeUnit.MILLISECONDS
            );
        }
    });
}
```

延迟双删本质上是**赌 500ms 内正在飞的并发读请求已经结束**，从而把旧值回填的概率进一步压低。它**不是强一致方案**（延时时间很难精确估算，且第二次删失败同样会丢），如果删失败不可接受，依然需要 Outbox、MQ 重试或 Binlog 订阅。

## 5. Binlog / CDC 订阅失效缓存

当多个微服务都会改同一张核心表、缓存 key 映射关系又很复杂时，把删缓存代码散落在每个写接口里极易漏删。更系统的方案是监听数据库变更日志：

<NoteFlow :steps="[
  { title: 'MySQL 写入 Binlog', desc: '任意服务更新数据都会落盘生成行级变更日志（ROW 格式）。' },
  { title: 'Canal / Debezium 伪装从库拉取', desc: '实时解析 Binlog 事件并投递到消息队列（RabbitMQ / Kafka）。' },
  { title: '统一缓存失效服务消费', desc: '按统一的 key 映射规则幂等删除 Redis 缓存；消费失败走 MQ 重试。' }
]" />

落地 CDC 要留意四件事：Binlog 传输和消费存在毫秒~秒级延迟；MQ 可能重复投递，删除动作必须天然幂等；全公司对这张表衍生的缓存 key 映射规则必须集中维护；还要监控消费堆积避免缓存长时间滞后。

## 6. 按业务分级选一致策略（不要一刀切）

| 业务场景 | 一致性要求 | 推荐方案 |
| :--- | :--- | :--- |
| 商品详情 | 允许秒级旧数据 | Cache Aside + 随机 TTL + `afterCommit` 删缓存 |
| 用户昵称与头像 | 允许短暂旧数据 | 写库后 `afterCommit` 删缓存 |
| 库存最终扣减 | 绝不允许只靠缓存 | MySQL 条件更新 + MQ 削峰 + 定时对账 |
| 订单核心状态 | 不建议拿缓存当事实 | 直接读库或极短 TTL 缓存 |
| 首页热门榜单 | 允许分钟级延迟 | 逻辑过期 + 异步刷新 |

写接口上线前顺手核对一遍：改了哪几张表、波及哪些单 key 或批量 key、删除有没有放到 `afterCommit` 之后、删失败有没有 TTL 或 Outbox 重试兜底。

---
title: 商品详情查询与缓存案例
sidebarTitle: 商品详情缓存案例
---

# 商品详情查询与缓存案例

电商系统里流量最集中的读接口往往就是商品详情页。如果每次用户点开商品都去 MySQL 里连查商品主表、图片表、SKU 表和类目表，高峰期不仅多表查询响应慢，爆款商品还会瞬间把同一批 SQL 打满数据库连接池，恶意爬虫拿一堆不存在的 ID 刷接口更是会直接穿透到数据库。这个案例把 Controller、Service、MyBatis、Redis 缓存防护和 Spring 事务提交后删缓存串成一条完整链路，同时始终守住一条底线：**Redis 只是读加速层，MySQL 才是唯一事实来源**。

## 接口契约与数据表模型

对外只暴露一个干净的只读端点 `GET /api/products/{productId}`，返回组装好的视图对象 `ProductDetailVO`（包含商品 ID、名称、价格、主图、轮播图列表和可售库存）。

在分层职责上，`ProductController` 只负责接住 HTTP 请求、提取路径参数并封装统一返回体 `ApiResult<ProductDetailVO>`，绝对不把任何 Redis Key 拼接或互斥锁逻辑写进 Controller：

```java
@RestController
@RequestMapping("/api/products")
public class ProductController {

    private final ProductDetailService productDetailService;

    public ProductController(ProductDetailService productDetailService) {
        this.productDetailService = productDetailService;
    }

    @GetMapping("/{productId}")
    public ApiResult<ProductDetailVO> detail(@PathVariable("productId") Long productId) {
        return ApiResult.success(productDetailService.getDetail(productId));
    }
}
```

这里用 Java `record` 定义不可变的 `ProductDetailVO`，与数据库实体 `ProductDO` 彻底隔离开——绝不直接把 `ProductDO` 暴露给前端，避免底层表字段变更或内部状态列意外泄漏（分层边界详见 [分层与 DTO 规范](./layering-dto.md)）：

```java
public record ProductDetailVO(
    Long id,
    String name,
    BigDecimal price,
    String mainImage,
    List<String> images,
    Integer stock
) {}
```

底层 MySQL 拆成 `product`（商品主表）和 `product_image`（商品图片表），图片表上建立联合索引 `idx_product_image_product_sort (product_id, sort_no)`，这样按 `product_id` 查询并 `ORDER BY sort_no ASC` 时可以直接利用索引有序性，避免 `Using filesort`：

```sql
CREATE TABLE product (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    name VARCHAR(128) NOT NULL,
    category_id BIGINT NOT NULL,
    price DECIMAL(10, 2) NOT NULL,
    status VARCHAR(32) NOT NULL,
    stock INT NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL
);

CREATE TABLE product_image (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    product_id BIGINT NOT NULL,
    image_url VARCHAR(512) NOT NULL,
    sort_no INT NOT NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_product_image_product_sort (product_id, sort_no)
);
```

回源查询只拉取上架商品（`status = 'ON_SALE'`）和按 `sort_no` 升序排列的图片 URL，不查多余大字段。

## 缓存 Key 规范与查询回源链路

所有 Redis Key 必须收口在专用常量工具类 `ProductRedisKeys` 里统一生成，带上应用前缀和业务域，避免不同模块 Key 撞车：

```java
public final class ProductRedisKeys {

    private static final String APP = "flashmart";

    private ProductRedisKeys() {}

    public static String detail(Long productId) {
        return APP + ":product:detail:" + productId;
    }

    public static String detailRebuildLock(Long productId) {
        return APP + ":product:detail:" + productId + ":rebuild-lock";
    }
}
```

三类 Key 的过期策略各有分工：正常商品详情设 **10~30 分钟并叠加随机抖动**，防止批量上架或定时预热的商品在同一秒集体过期引发缓存雪崩；不存在商品的**空值占位符（`__NULL__`）设 1~3 分钟短 TTL**，既拦住穿透又不至于商品新上架后长期读不到；**重建互斥锁设 3~10 秒**，防止持有锁的实例突然宕机导致死锁。

整个读请求在 `ProductDetailService` 中的流转路径如下：

<NoteFlow :steps="[
  { title: '参数前置拦截', tag: 'Fail-Fast', desc: '校验 productId 非空且大于 0，非法负数或 0 直接抛参数异常，连 Redis 都不必访问。' },
  { title: '查 Redis 缓存', tag: 'Cache Aside', desc: '命中正常 JSON 则反序列化返回；命中 __NULL__ 哨兵值直接抛商品不存在异常。' },
  { title: '互斥锁回源重建', tag: '防缓存击穿', desc: '未命中时用 SET NX EX 抢占 rebuild-lock；抢到锁的线程查 MySQL 拼 VO 并写回缓存。' },
  { title: '未抢到锁短暂等待', tag: '削峰兜底', desc: '其余并发线程短暂休眠（如 50ms）后重试读 Redis，避免瞬间上千条相同 SQL 打爆数据库。' }
]" />

把核心查询与互斥锁重建代码摊开来看，每个依赖类和关键步骤的职责都很明确：

```java
@Service
public class ProductDetailService {

    private static final String NULL_VALUE = "__NULL__";
    private static final DefaultRedisScript<Long> UNLOCK_SCRIPT = new DefaultRedisScript<>(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        Long.class
    );

    private final StringRedisTemplate stringRedisTemplate;
    private final ObjectMapper objectMapper;
    private final ProductMapper productMapper;
    private final ProductImageMapper productImageMapper;
    private final ProductConverter productConverter;

    public ProductDetailService(StringRedisTemplate stringRedisTemplate,
                                ObjectMapper objectMapper,
                                ProductMapper productMapper,
                                ProductImageMapper productImageMapper,
                                ProductConverter productConverter) {
        this.stringRedisTemplate = stringRedisTemplate;
        this.objectMapper = objectMapper;
        this.productMapper = productMapper;
        this.productImageMapper = productImageMapper;
        this.productConverter = productConverter;
    }

    public ProductDetailVO getDetail(Long productId) {
        if (productId == null || productId <= 0) {
            throw new BizException(ErrorCode.INVALID_PARAM);
        }

        String key = ProductRedisKeys.detail(productId);
        String cached = stringRedisTemplate.opsForValue().get(key);
        if (NULL_VALUE.equals(cached)) {
            throw new BizException(ErrorCode.PRODUCT_NOT_FOUND);
        }
        if (StringUtils.hasText(cached)) {
            return readDetailOrReload(productId, cached);
        }
        return rebuildWithMutex(productId);
    }

    private ProductDetailVO rebuildWithMutex(Long productId) {
        String lockKey = ProductRedisKeys.detailRebuildLock(productId);
        String lockValue = UUID.randomUUID().toString();
        Boolean locked = stringRedisTemplate.opsForValue()
            .setIfAbsent(lockKey, lockValue, Duration.ofSeconds(5));

        if (Boolean.TRUE.equals(locked)) {
            try {
                // 双重检查（Double-Check）：拿到锁后再看一眼缓存，防止前一个线程刚写完释放锁
                String recheck = stringRedisTemplate.opsForValue().get(ProductRedisKeys.detail(productId));
                if (NULL_VALUE.equals(recheck)) {
                    throw new BizException(ErrorCode.PRODUCT_NOT_FOUND);
                }
                if (StringUtils.hasText(recheck)) {
                    return readDetailOrReload(productId, recheck);
                }
                return loadFromDbAndRefresh(productId);
            } finally {
                // Lua 原子校验并释放锁，严禁直接 del(lockKey) 误删他人持有的锁
                stringRedisTemplate.execute(UNLOCK_SCRIPT, List.of(lockKey), lockValue);
            }
        }

        sleepSilently(Duration.ofMillis(50));
        String cached = stringRedisTemplate.opsForValue().get(ProductRedisKeys.detail(productId));
        if (NULL_VALUE.equals(cached)) {
            throw new BizException(ErrorCode.PRODUCT_NOT_FOUND);
        }
        if (StringUtils.hasText(cached)) {
            return readDetailOrReload(productId, cached);
        }
        // 等待一次后仍未命中，兜底直查 DB（生产可配合限流防止慢查放大）
        return loadFromDbWithoutRefresh(productId);
    }

    private ProductDetailVO loadFromDbAndRefresh(Long productId) {
        ProductDO product = productMapper.selectOnSaleById(productId);
        if (product == null) {
            stringRedisTemplate.opsForValue().set(
                ProductRedisKeys.detail(productId), NULL_VALUE, Duration.ofMinutes(1)
            );
            throw new BizException(ErrorCode.PRODUCT_NOT_FOUND);
        }

        List<ProductImageDO> images = productImageMapper.selectByProductId(productId);
        ProductDetailVO detail = productConverter.toDetailVO(product, images);

        // 基础 TTL 10 分钟 + 30~300 秒随机抖动，打散同一批商品的过期时间
        Duration ttl = Duration.ofMinutes(10)
            .plusSeconds(ThreadLocalRandom.current().nextInt(30, 300));
        stringRedisTemplate.opsForValue().set(ProductRedisKeys.detail(productId), writeJson(detail), ttl);
        return detail;
    }

    private ProductDetailVO readDetailOrReload(Long productId, String cached) {
        try {
            return objectMapper.readValue(cached, ProductDetailVO.class);
        } catch (JsonProcessingException e) {
            // 缓存结构升级或出现脏 JSON 时自愈：删掉坏 Key 并回源重建，而非持续报错
            stringRedisTemplate.delete(ProductRedisKeys.detail(productId));
            return loadFromDbAndRefresh(productId);
        }
    }
}
```

这里有三个底层细节很关键：

- **锁的值必须是唯一随机串（UUID）并配合 Lua 释放**：如果线程 A 拿到锁后发生 Full GC 卡顿 6 秒，锁在第 5 秒自动过期被线程 B 抢走，线程 A 醒来若直接 `del(lockKey)` 就会把线程 B 的锁误删。通过 `DefaultRedisScript` 在 Redis 服务端原子执行“比对 `ARGV[1]` 再删除”，才能彻底杜绝误删；生产环境也可以直接用 Redisson 的 `RLock` 获得自动续期看门狗能力。
- **反序列化失败要能自愈**：版本迭代给 `ProductDetailVO` 改了字段类型后，老缓存 JSON 可能会触发 `JsonProcessingException`。如果只抛异常不删 Key，用户在整个 TTL 期间都会一直看到报错页；在 `catch` 里删掉脏 Key 并回源一次，系统就能自动恢复。
- **写操作后的缓存失效必须在 `afterCommit` 执行**：千万不要在 `@Transactional` 方法体中间顺手调用 `stringRedisTemplate.delete(...)`。

## 商品更新：为什么在 `afterCommit` 删除缓存

当运营修改商品价格或替换轮播图时，采用标准的 **Cache Aside（更新数据库后删除缓存）**，而不是直接往 Redis 里写新值——因为商品详情是由多张表聚合出来的，直接更新缓存不仅容易漏拼关联字段，并发更新时还可能出现“先改库后改缓存”的写乱序覆盖。

更关键的是删除缓存的**时机**：必须通过 `TransactionSynchronizationManager.registerSynchronization` 把删缓存动作延迟到数据库事务真正提交之后执行（原理详见 [Spring 事务回滚规则](./transactional-rollback.md) 与 [本地事务与外部副作用](./transaction-outbox-side-effects.md)）：

```java
@Transactional(rollbackFor = Exception.class)
public void updateProduct(UpdateProductCommand command) {
    productMapper.updateById(command.toProductDO());
    productImageMapper.replaceImages(command.productId(), command.images());

    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
            stringRedisTemplate.delete(ProductRedisKeys.detail(command.productId()));
        }
    });
}
```

如果把 `delete` 写在事务提交前，就会出现两个问题：一是事务还没 `COMMIT`（MySQL 隔离级别下别的连接还看不到新数据），此时另一个读请求进来发现缓存空了，立刻查出旧数据写回 Redis，等你事务提交完，缓存里已经躺着一份要活 10~30 分钟的脏数据；二是如果后面某步抛异常触发事务回滚，提前删缓存就白白制造了一次不必要的缓存穿透。如果业务连“删缓存那一下恰好 Redis 网络抖动失败”都不能容忍，就需要进一步引入本地消息表（Outbox）或订阅 MySQL Binlog 异步重试删除，更多缓存一致性演进方案可以参考 [Redis 与 MySQL 缓存一致性](/notes/redis/cache-consistency.md) 与 [Redis 缓存异常治理](/notes/redis/cache-problems.md)。

## 并发异常对照与回归验证要点

把上线前必须覆盖的异常场景和自测用例收拢成一张对照表，写完集成测试逐条跑通就能心里有底：

| 异常 / 测试场景 | 预期机制与验证结果 |
| --- | --- |
| 商品首次查询与二次命中 | 首次查 DB 拼 `ProductDetailVO` 并写入带随机抖动 TTL 的 Redis Key；第二次请求直接命中 Redis，不触发 SQL |
| 非法 ID（`null`、`0`、负数） | 在 Service 入口直接抛 `INVALID_PARAM`，零 Redis / DB 访问 |
| 不存在或已下架商品反复请求 | 首次回源查无结果后写入短 TTL `__NULL__` 空值缓存，后续请求直接拦截返回 `PRODUCT_NOT_FOUND` |
| 爆款商品过期瞬间高并发涌入 | 只有 1 个线程抢到 `rebuild-lock` 回源查 DB，其余线程短等待后直接读到新缓存 |
| 商品更新事务提交 vs 回滚 | 事务提交时触发 `afterCommit` 删除旧缓存；事务中途抛异常回滚时绝不删缓存 |
| Redis 中存留损坏 JSON | `readDetailOrReload` 捕获 `JsonProcessingException`，自动清理脏 Key 并回源重建 |
| Redis 集群整体不可用 | 捕获连接异常并触发 Sentinel 限流保护后降级查 DB 或返回服务繁忙，不让异常直接击垮数据库 |

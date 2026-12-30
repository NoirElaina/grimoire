---
title: Java Stream 使用笔记
sidebarTitle: Java Stream
---

# Java Stream 使用笔记

Java Stream 并不是为了消灭所有的 `for` 循环，它的核心价值是把“筛选、转换、分组、聚合”这类**纯内存集合的数据加工**表达得像流水线一样清晰。什么时候该用 Stream、什么时候该老老实实写普通循环，界限很明确：**纯内存数据加工用 Stream 赏心悦目；一旦掺杂了数据库写入、发 MQ、复杂事务边界或需要精细控制异常与重试，普通 `for` 循环反而更清楚、更安全。**

## 惰性求值模型：中间操作 vs 终端操作

理解 Stream 性能与行为的第一步，是分清它的两类操作：

<NoteFlow :steps="[
  { title: '1. 创建源（Source）', desc: '通过集合的 stream() 获取流对象，此时尚未开始遍历任何元素' },
  { title: '2. 中间操作（Intermediate）', desc: 'filter、map、flatMap、distinct、sorted 等只负责拼接流水线节点，全部惰性不执行' },
  { title: '3. 终端操作（Terminal）', desc: '遇到 toList()、collect()、count()、anyMatch() 等终端操作时，才一次性触发整条流水线求值' }
]" />

这种惰性模型的好处是**算子融合与短路优化**：比如一万条订单里先 `filter` 再 `map` 再 `findFirst()`，底层并不会先把一万条全过滤完生成一个临时列表再全映射一遍，而是把一条元素送进整条流水线，只要第一条符合条件的订单命中，`findFirst()` 立刻短路停止遍历。同理，`anyMatch`、`allMatch`、`noneMatch` 也都具备短路特性。

## 筛选与转换：`filter`、`map` 与 `flatMap`

**`filter`** 用于按条件留存元素。当条件有两三个时，拆成多个 `filter` 链式调用或直接抽成语义化的私有断言方法（如 `.filter(this::isValidPaidOrder)`），远比把一长串 `&&` 挤在一行里好读得多。

**`map`** 做一对一转换，最常见的场景是 Entity 转 VO。把字段映射逻辑收拢到 VO 自身的静态工厂方法（配合 Java `record` 非常清爽），Service 层就只需要一句 `.map(OrderVO::from)`：

```java
public record OrderVO(Long id, String orderNo, String status, BigDecimal amount) {
    public static OrderVO from(Order order) {
        return new OrderVO(order.getId(), order.getOrderNo(), order.getStatus().name(), order.getAmount());
    }
}

List<OrderVO> orderVOList = orders.stream()
        .map(OrderVO::from)
        .toList();
```

**`flatMap`** 做一对多摊平。假设每个 `Order` 下都挂着一个 `List<OrderItem>`，如果用 `map(Order::getItems)` 得到的是嵌套的 `Stream<List<OrderItem>>`；换成 `flatMap` 就能把所有订单明细直接摊平为一条 `Stream<OrderItem>`。切记 Stream **不会自动帮你吞掉 `null`**，嵌套集合可能为 `null` 时务必先用 `Optional` 兜底：

```java
List<OrderItem> allItems = orders.stream()
        .flatMap(order -> Optional.ofNullable(order.getItems())
                .orElseGet(List::of)
                .stream())
        .toList();
```

## 后端高频套路：批量回填、分组、聚合与排序

后端写查询聚合接口时，最经典的一套组合拳就是**“提 ID -> 批量查 -> 转 Map -> 内存回填”**，彻底消灭在 Stream 里逐条查库导致的 N+1 问题：

```java
// 1. 提取去重后的非空 userId 列表
List<Long> userIds = orders.stream()
        .map(Order::getUserId)
        .filter(Objects::nonNull)
        .distinct()
        .toList();

// 2. 一次性批量查库并转成 Map（切忌在 map() 里逐条调用 findById）
Map<Long, User> userMap = userRepository.findByIds(userIds).stream()
        .collect(Collectors.toMap(
                User::getId,
                Function.identity(),
                (oldVal, newVal) -> newVal // 显式指定重复 key 合并策略，防 IllegalStateException
        ));

// 3. 内存 O(1) 回填组装 VO
List<UserVO> users = orders.stream()
        .map(order -> userMap.get(order.getUserId()))
        .filter(Objects::nonNull)
        .map(UserVO::from)
        .toList();
```

关于 **`Collectors.toMap`** 有两个实战必踩坑：一是默认两参数重载遇到重复 key 会直接抛 `IllegalStateException`，工程上养成习惯显式传入第三个合并参数（保留新值 `(a, b) -> b` 或保留旧值 `(a, b) -> a`）；二是如果要求保持流里的原始顺序，记得传入第四个容器工厂参数 `LinkedHashMap::new`。

其他三个高频终端收集与聚合操作同样要注意细节：
- **`Collectors.groupingBy` 分组与下游归约**：单参数 `groupingBy(Order::getStatus)` 按状态聚成 `Map<OrderStatus, List<Order>>`；配合第二个下游收集器可以一步统计数量（`Collectors.counting()`）或汇总金额（`Collectors.mapping(Order::getAmount, Collectors.reducing(BigDecimal.ZERO, BigDecimal::add))`）。但一旦嵌套超过两层，代码会迅速变得晦涩难懂，果断退回普通 `for` 循环。
- **`reduce` 汇总金额**：金额计算一律用 `BigDecimal` 配合 `.filter(Objects::nonNull).reduce(BigDecimal.ZERO, BigDecimal::add)`，**绝对不要图省事用 `mapToDouble(...).sum()`**，二进制浮点精度丢失在财务和订单场景里是致命事故。
- **`sorted` 与 `null` 安全**：倒序排创建时间用 `Comparator.comparing(Order::getCreatedAt).reversed()`；如果排序字段可能为 `null`（如未支付订单的 `paidAt`），必须用 `Comparator.nullsLast(Comparator.naturalOrder())` 包裹，否则直接抛 `NullPointerException`。另外，数据量大的分页排序优先下推给数据库索引完成，别把几万行全拉进 JVM 内存再排序。

## 几个容易踩进坑里的 API 细节

1. **`Stream.toList()` 与 `Collectors.toList()` 的可变性差异**：Java 16 起新增了简洁的 `.toList()`，但它返回的是**不可变 List**（底层 `Collections.unmodifiableList`），后续如果再调 `add()` 或 `sort()` 会直接抛 `UnsupportedOperationException`！需要二次修改时要么包一层 `new ArrayList<>(...)`，要么显式使用 `.collect(Collectors.toList())`（Java 8 项目也只能用后者）。
2. **`findFirst()` vs `findAny()` 与 `Optional` 取值**：串行流里优先用 `findFirst()` 语义明确；拿到 `Optional<Order>` 后别直接盲调 `.get()`，改用 `.orElseThrow(() -> new BizException("订单不存在"))` 或 `.orElse(...)`。
3. **`peek()` 只用于临时调试，严禁写业务逻辑**：`peek` 设计初衷是在流水线中间打印日志观察数据（而且某些短路或 `count()` 优化下 JVM 甚至可能跳过执行 `peek`），绝对不要在 `peek` 里调用 `order.setStatus(...)` 修改对象状态。
4. **`forEach()` 不适合编排带副作用的复杂业务**：打印日志用 `orders.forEach(...)` 没问题，但把“更新订单状态 + 发 MQ + 调远程接口”全塞进 `forEach` Lambda 里，会让事务边界、受检异常处理、重试与补偿变得一团糟，直接写显式 `for (Order order : orders)` 清晰得多。
5. **谨慎对待 `parallelStream()`**：`parallelStream()` 默认把任务提交到整个 JVM 共享的公共线程池 `ForkJoinPool.commonPool()`（默认线程数等于 `CPU 核数 - 1`）。它只适合**纯 CPU 计算、无共享状态、数据量足够大**的场景。在后端 Web 服务里，**严禁在 `parallelStream` 里执行数据库查询、HTTP 远程调用、发 MQ 或依赖 `ThreadLocal` 事务上下文的操作**——否则不仅会瞬间拖死全局公共线程池导致其他异步任务饥饿，还会丢失 Spring 事务上下文、打爆数据库连接池。
6. **上游防 `null` 习惯**：自己写查询方法时优先返回空集合（`List.of()` / `Collections.emptyList()`）而不是 `null`；消费第三方或不确定来源的集合时，养成 `Optional.ofNullable(orders).orElseGet(List::of).stream()` 的防御习惯。

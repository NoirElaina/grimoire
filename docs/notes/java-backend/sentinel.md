---
title: Sentinel 使用笔记
sidebarTitle: Sentinel
---

# Sentinel 使用笔记

在微服务架构里，哪怕单个接口的业务逻辑写得再严谨，只要外部流量突发或者某个下游数据库抖动，没有保护机制的系统很快就会把 Tomcat 线程池打满，引发连锁雪崩。Sentinel 的核心思路是把系统里的每一个关键入口、远程调用和消息消费都抽象成**资源（Resource）**，在请求经过时通过责任链式的**插槽链（ProcessorSlotChain）**实时统计指标，一旦触碰预设阈值就立刻限流、降级或触发系统保护，把故障锁死在局部。

## 核心原理：资源、插槽链与滑动时间窗

接入 Sentinel 只需要引入 `spring-cloud-starter-alibaba-sentinel`，并在 `application.yml` 里指明控制台地址和客户端上报端口：

```yaml
spring:
  cloud:
    sentinel:
      transport:
        dashboard: 127.0.0.1:8858 # Sentinel Dashboard 地址
        port: 8719                # 客户端暴露给控制台拉取监控与推送规则的 HTTP 端口
      eager: true                 # 启动时立刻向控制台注册，不必等到第一次请求进来
feign:
  sentinel:
    enabled: true                 # 将 OpenFeign 客户端调用自动纳入 Sentinel 资源保护
```

很多同学初次用 Sentinel 时会疑惑：控制台上为什么刚启动看不到任何接口？因为默认是懒加载初始化，加上 `eager: true` 或先发一笔真实请求，客户端才会通过 `8719` 端口与控制台建立心跳。

在底层，每一次受保护的资源调用都会通过 `SphU.entry(resourceName)` 穿过一条由 `SlotChainProvider` 组装的责任链：

<NoteFlow :steps="[
  { title: '构建调用树', tag: 'NodeSelectorSlot / ClusterBuilderSlot', desc: '按调用链路上下文创建 DefaultNode 与资源全局唯一的 ClusterNode，记录调用拓扑关系。' },
  { title: '滑动窗口统计', tag: 'StatisticSlot', desc: '基于 LeapArray 环形数组实现毫秒级滑动时间窗，无锁 CAS 统计实时 QPS、并发线程数、RT 与异常数。' },
  { title: '规则实时校验', tag: 'FlowSlot / DegradeSlot / SystemSlot', desc: '依次校验授权、系统负载、流控、热点参数与熔断规则；任何一条不满足立即抛出对应的 BlockException 子类。' },
  { title: '执行或降级', tag: 'Entry / Tracer', desc: '放行后执行真实业务；若抛出业务异常则由 Tracer.trace(ex) 记入异常指标，供熔断器计算异常比例。' }
]" />

为了方便监控告警和规则持久化，**资源名一定要稳定且带层级语义**，不要直接把带动态路径参数的原始 URL 当成资源名，推荐统一按 `域.动作` 命名，例如：

- 核心业务入口：`order.create`、`order.pay`
- 远程依赖调用：`remote.user.getById`、`remote.inventory.deduct`
- 异步消息消费：`mq.orderPaid.consume`

## `@SentinelResource`：分清 `blockHandler` 与 `fallback`

在方法级别通过 `@SentinelResource` 声明资源时，最容易混淆的两个属性是 `blockHandler` 和 `fallback`，它们接管的异常类型截然不同：

```java
@Service
public class OrderFacade {

    @SentinelResource(
        value = "order.create",
        blockHandler = "handleCreateBlock",
        blockHandlerClass = OrderBlockHandlers.class,
        fallback = "handleCreateFallback",
        fallbackClass = OrderFallbacks.class,
        exceptionsToIgnore = { IllegalArgumentException.class }
    )
    public OrderCreateResp createOrder(OrderCreateReq req) {
        return orderService.create(req);
    }
}
```

把这几个关键参数拆开看：

- **`blockHandler`（只接管 `BlockException`）**：当请求被限流（`FlowException`）、熔断（`DegradeException`）、热点参数拦截（`ParamFlowException`）、系统保护（`SystemBlockException`）或授权拦截（`AuthorityException`）时触发。方法签名必须与原方法返回值一致、参数列表完全相同，并在最后多出一个 `BlockException ex` 参数。
- **`fallback`（接管业务 `Throwable`）**：当原方法抛出普通业务异常或运行时异常（非 `BlockException`）时触发，可用于统一兜底或记录异常指标。方法签名与原方法一致，末尾可选增加一个 `Throwable ex` 参数；`exceptionsToIgnore` 可以排除参数校验失败这类不需要触发降级的合法异常。
- **抽离到外部类时必须是 `public static`**：当指定了 `blockHandlerClass` 或 `fallbackClass` 时，对应的处理方法必须声明为 `public static`，因为 Sentinel 的 `SentinelResourceAspect` 底层通过反射直接调用静态方法，如果忘了加 `static` 会静默失效并直接把原异常抛给上层。

## 五类核心规则的适用场景与机制

Sentinel 的保护能力可以按维度拆成五类规则，不同规则解决的瓶颈完全不同：

<NoteTree :nodes="[
  {
    name: 'Sentinel 保护规则体系',
    tag: '五维治理',
    note: '按流量入口、下游依赖、热点参数与宿主机负载分层防护',
    children: [
      {
        name: '流量控制（FlowRule）',
        tag: '限入口',
        note: '支持 QPS 阈值与并发线程数阈值两种模式',
        children: [
          { name: '直接拒绝（Fast Fail）', tag: 'controlBehavior=0', note: '超出阈值立刻抛出 FlowException，适合常规 API 防过载' },
          { name: '冷启动预热（Warm Up）', tag: 'controlBehavior=1', note: '基于令牌桶在预热时长内将允许 QPS 从 threshold/3 平滑拉升到目标值，防止刚重启的服务被瞬时流量打死' },
          { name: '匀速排队（Rate Limiter）', tag: 'controlBehavior=2', note: '基于漏桶算法让突发请求按固定间隔匀速通过，超出 maxQueueingTimeMs 再拒绝，适合消息削峰填谷' }
        ]
      },
      {
        name: '熔断降级（DegradeRule）',
        tag: '防雪崩',
        note: '类似断路器状态机（Closed -> Open -> Half-Open），按慢调用比例、异常比例或异常数触发',
        children: [
          { name: '慢调用比例（SLOW_REQUEST_RATIO）', tag: '首选策略', note: '统计窗口内 RT 超过 maxRt 的请求占比高于 slowRatioThreshold 且请求数达标，即进入熔断窗口' },
          { name: '异常比例 / 异常数', tag: 'ERROR_RATIO / COUNT', note: '下游大面积报错时快速熔断，经过 timeWindow 后放行一次探测请求验证恢复情况' }
        ]
      },
      {
        name: '热点参数限流（ParamFlowRule）',
        tag: '防单点打爆',
        note: '按方法参数索引（paramIdx）统计高频 Key，支持给特定爆款商品 ID 或异常大户设置单独例外阈值'
      },
      {
        name: '系统自适应保护（SystemRule）',
        tag: '保宿主机',
        note: '从全局入口维度监控 Linux Load1、CPU 使用率、平均 RT、入口 QPS 和并发线程数，按 BBR 思路防止机器彻底失联'
      },
      {
        name: '黑白名单授权（AuthorityRule）',
        tag: '来源控制',
        note: '配合 RequestOriginParser 解析调用方 origin（如网关标识、AppKey），按白名单或黑名单拦截非法来源' }
    ]
  }
]" />

其中，**慢调用比例熔断**在实战中远比单纯的异常数熔断更重要。因为线上很多时候下游并不是立刻抛 500，而是数据库锁等待或 Full GC 导致接口卡死 5 秒才返回——此时异常率为 0，但上游线程池已经被彻底占满。把慢调用阈值（`count` 即最大允许 RT）和比例阈值配好，才能在线程池耗尽前及时切断慢依赖。

## 结合 OpenFeign 与分级降级策略

开启 `feign.sentinel.enabled: true` 后，Sentinel 会自动把每个 OpenFeign 方法注册成形如 `GET:http://user-service/api/v1/users/{userId}` 的资源，并在触发限流或熔断时直接回调你在 `@FeignClient` 上配置的 `FallbackFactory`（详见 [OpenFeign 使用笔记](./openfeign.md)）。

写降级逻辑时，一定要按业务重要性做分级，不能一刀切：

| 依赖类型 | 典型场景 | 合理降级策略 |
| --- | --- | --- |
| 非核心弱读依赖 | 商品详情页推荐列表、评论数、用户头像昵称、营销角标 | 返回空集合、默认占位数据或兜底缓存，确保核心页面可打开 |
| 核心读依赖 | 商品基础价格、可售状态、登录态校验 | 优先回退短周期本地/Redis 缓存；无安全缓存时快速失败并提示重试 |
| 核心写与账务依赖 | 下单扣库存、支付扣款、余额转账、权限变更 | **严禁返回假成功**，必须明确抛出限流/服务繁忙异常，保护账务与库存一致性 |

## 规则持久化：接入 Nacos 动态数据源

Sentinel Dashboard 默认把规则存在客户端内存中，**应用一重启，所有在控制台里点出来的规则就会全部清空**。生产环境必须引入 `sentinel-datasource-nacos`，把流控、熔断、系统、热点参数和授权规则持久化到 [Nacos](./nacos.md) 的 JSON 配置里：

```yaml
spring:
  cloud:
    sentinel:
      datasource:
        flow:
          nacos:
            server-addr: ${NACOS_SERVER_ADDR:127.0.0.1:8848}
            namespace: ${NACOS_NAMESPACE:prod}
            group-id: SENTINEL_GROUP
            data-id: ${spring.application.name}-flow-rules.json
            data-type: json
            rule-type: flow
        degrade:
          nacos:
            server-addr: ${NACOS_SERVER_ADDR:127.0.0.1:8848}
            namespace: ${NACOS_NAMESPACE:prod}
            group-id: SENTINEL_GROUP
            data-id: ${spring.application.name}-degrade-rules.json
            data-type: json
            rule-type: degrade
```

`rule-type` 支持 `flow`、`degrade`、`param-flow`、`system`、`authority` 五种标准类型。客户端启动时通过 `NacosDataSource` 自动加载对应 JSON 并注册监听器；后续只需在 Nacos 修改并发布 JSON（带变更审计和历史回滚），所有实例就会通过 gRPC 推送实时更新本地规则。

::: tip 生产上线前先演练“触发与恢复”
限流和熔断规则不是配完就完事的静态文档：在压测环境用低阈值亲自打一次限流，确认 `blockHandler` 返回的 HTTP 状态码和错误码符合 [异常与错误码设计](./exception-error-code.md)，再模拟下游注入 3 秒延迟验证慢调用熔断触发及半开探测恢复，能避免真到流量高峰时才发现 `static` 漏写或异常被全局拦截器吞掉。
:::

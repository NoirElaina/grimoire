---
title: Java 后端分层与 DTO
sidebarTitle: 分层与 DTO
---

# Java 后端分层与 DTO

很多后端项目刚开始写得飞快，三个月后却谁都不敢动：改一个数据库字段名，前端十几个页面跟着报错；想把下单逻辑复用给定时任务或 MQ 消费者，却发现 Service 方法入参里绑着 `HttpServletRequest`；两个 Service 互相注入，一启动就报循环依赖。这些烂尾代码的共同病根，都是**分层职责串味**与**数据对象混用**。

## 为什么必须区分 Request、Command、DO 与 VO

在规范的 Java 后端工程里，不同边界流动的数据应当由不同语义的对象承载，绝不能用一个数据库 `Entity` 一撸到底：

| 对象类型 | 所在层与核心用途 | 是否暴露给外部/前端 |
| --- | --- | --- |
| `Request` | Controller 接收 HTTP JSON/Query 入参，承载 `@Valid` 格式校验 | 是（输入契约） |
| `Command` / `Query` | Service 层接收的纯业务指令或查询条件，脱离 Web 协议 | 否 |
| `VO` / `Response` | Controller 返回给前端的视图对象，按页面所需组装与脱敏 | 是（输出契约） |
| `DTO` | 微服务 RPC 或跨模块之间传输数据的中性载体 | 视服务边界而定 |
| `DO` / `Entity` | 与数据库表字段一一映射的持久化对象 | **绝不直接暴露** |
| `Domain` | 复杂业务场景下封装行为与不变式的充血领域对象 | 否 |

直接把数据库 `Entity` 返回给前端有四个立竿见影的隐患：暴露 `deleted`、`version`、内部审计时间甚至密码哈希等敏感字段；数据库重构改列名直接破坏前端接口；前端往往需要多表聚合字段和枚举中文文案，硬塞进 `Entity` 会污染表结构映射；前端传入多余字段时若直接 `BeanUtils.copyProperties` 进 `Entity`，还会引发批量赋值（Mass Assignment）安全漏洞。

至于 `Request` 和 `Command` 什么时候拆：简单 CRUD 接口可以直接复用，但核心写接口强烈建议拆开——`Request` 属于 HTTP 协议层，`Command` 属于纯业务层，拆分后 MQ 消费、定时任务或 gRPC 接口都能直接构造 `Command` 复用同一套 Service 逻辑。

## 包结构演进：按业务模块优先组织

项目刚起步只有两三个表时，按技术大包（`controller` / `service` / `mapper` / `entity`）平铺看起来很整齐；但只要业务膨胀到十几个模块，所有 Controller 和 Entity 挤在同一个包里，找文件全靠全局搜索，高内聚荡然无存。更适合长期演进的组织方式是**公共基建 + 业务模块自治**：

<NoteTree :nodes="[
  {
    name: 'org.example.flashmart',
    tag: '项目根包',
    children: [
      { name: 'common/', tag: '公共底座', note: 'config、exception、web 通用组件与错误码' },
      {
        name: 'user/',
        tag: '用户模块',
        note: '内聚 controller / service / mapper / entity / request / response / converter'
      },
      {
        name: 'order/',
        tag: '订单模块',
        note: '内聚 controller / service / mapper / entity / request / response / converter'
      }
    ]
  }
]" />

## 各层职责红线与典型代码边界

### Controller 层：只管 HTTP 协议适配

Controller 的全部职责是接收并校验 HTTP 入参（`@Valid`）、将 `Request` 转为 `Command`、调用 Service 并把返回值包进 `ApiResult`。它**绝不应该**出现手写 SQL、开启 `@Transactional`、直接注入多个 Mapper 拼业务规则，或直接读写 Redis/MQ。

### Service 层：清晰可读的业务编排与事务边界

优秀的 Service 方法读起来应当像一份清晰的业务步骤清单：**校验业务规则 → 持久化核心数据 → 隔离缓存/事件/日志副作用 → 返回结果**。同时，**事务边界（`@Transactional(rollbackFor = Exception.class)`）应当稳定落在 Service 层**——放在 Controller 会被 HTTP 细节污染且无法被非 Web 入口复用，放在 Mapper 则因为单次业务通常跨越多个 Mapper 写入而粒度过细。

如果单个 Service 类膨胀到上千行、一个方法跨好几屏，就该果断拆分：把复杂业务校验抽成 Validator、把多分支逻辑抽成策略类、把第三方 RPC 包装进防腐网关（Gateway）、把缓存读写收口到独立 Cache 组件，并借助 `afterCommit` 或本地消息表隔离外部副作用（详见 [本地事务与外部副作用](/notes/java-backend/transaction-outbox-side-effects)）。

### Mapper / Repository 层：纯粹的数据访问

Mapper 只负责 SQL 执行与对象映射，不承载业务分支。方法命名要直接体现查询或更新意图（如 `selectDetailById`、`updateStatusByIdAndStatus`、`decreaseStock`）。尤其在并发扣减库存、推进订单状态机时，**条件更新（CAS 风格 SQL）应直接写在 Mapper 层**，由 Service 根据受影响行数（`rows == 1`）判定业务成败：

```sql
update sku_stock
set available_stock = available_stock - #{count}
where sku_id = #{skuId}
  and available_stock >= #{count}
```

### Converter 层：收口对象转换

不要把一堆 `setXxx(getXxx())` 转换代码复制粘贴到各个 Controller 和 Service 里。统一抽成 `ProductConverter`（手写清晰静态/组件方法或使用编译期生成代码的 MapStruct，避免反射型的 `BeanUtils.copyProperties` 隐藏字段类型不匹配隐患），集中处理 `Command -> DO`、`DO -> VO` 以及枚举展示文案映射。

## 跨模块调用的防环纪律

在单体应用中，`order.service` 调用 `product.service` 查询商品快照完全正常，但必须守住**单向依赖**红线。一旦出现 `OrderService -> ProductService` 且 `ProductService -> OrderService` 的双向互调，不仅会让模块边界彻底糊掉，还会直接触发 Spring Boot 2.6+ 默认禁止的循环依赖报错（详见 [Bean 生命周期与循环依赖](/notes/java-backend/spring-bean-lifecycle)）。

遇到双向依赖苗头时，立刻用三种手段拆环：将双方共用的只读数据查询下沉到独立的公共查询组件（Reader/QueryService）；将“动作完成后的通知”改为发布 Spring 领域事件或 MQ 消息解耦；或者抽象出薄薄一层防腐接口，只暴露极简的应用服务契约。

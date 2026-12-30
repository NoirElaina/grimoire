---
title: Java 后端总览
sidebarTitle: 专题首页
---

# Java 后端学习笔记

Java 后端的知识面铺得很开：语言集合与并发、设计模式、Spring 全家桶、MyBatis 数据访问、事务与一致性、微服务治理，单拎哪一块都能写一本书。整个专题按“语言底层 -> Spring 地基 -> 工程规范 -> 数据访问 -> 事务一致性 -> 综合实战 -> 微服务组件”的脉络来组织，每篇都尽量沿着真实线上问题和源码底层展开，不流于概念罗列。

## 知识脉络

<NoteTree :nodes="[
  {
    name: 'Java 后端核心体系',
    children: [
      { name: 'Java 集合与流', note: 'Stream 流水线、常用集合选型、HashMap 扰动/树化/扩容底层' },
      { name: 'Java 并发编程', note: 'JMM 与 volatile、CAS/LongAdder、synchronized 锁升级、AQS/Lock、ThreadLocal、线程池' },
      { name: 'Java 设计模式', note: '创建型、结构型、行为型模式在业务与框架源码里的真实落地' },
      { name: 'Spring 地基', note: 'IoC/DI、Bean 生命周期与三级缓存、AOP 代理、Boot 自动配置、MVC 请求链路、多环境 Profile' },
      { name: '工程规范与安全', note: '项目骨架、分层与 DTO、接口设计、参数校验、统一异常、TraceId 审计、Maven、Filter/Interceptor、JWT 与排障' },
      { name: '数据访问层', note: 'MyBatis 核心执行链路、XML 动态 SQL、MyBatis-Plus 插件、Flyway 版本化迁移' },
      { name: '事务与一致性', note: '回滚规则、传播行为、常见失效场景、本地事务与 Outbox 外部副作用、转账/订单一致性' },
      { name: '综合业务案例', note: '商品详情缓存治理、用户登录鉴权全链路、订单超时关闭闭环' },
      { name: '微服务与通信组件', note: 'OpenFeign、Protobuf、gRPC、Netty、Nacos、Sentinel' }
    ]
  }
]" />

## 篇目导读

### Java 集合与流

| 笔记 | 核心内容 |
| --- | --- |
| [Java Stream](/notes/java-backend/java-stream) | Stream 惰性求值模型、常用转换分组聚合与 `parallelStream` 避坑 |
| [Java 常用集合](/notes/java-backend/java-collections) | `List` / `Set` / `Map` / `Deque` 底层数据结构、fail-fast 与并发选型 |
| [Java HashMap 结构](/notes/java-backend/hashmap-structure) | 扰动函数、2 的幂定位、泊松分布与 8/64 树化、高低位扩容拆分 |

### Java 并发

| 笔记 | 核心内容 |
| --- | --- |
| [JDK 常见线程池](/notes/java-backend/java-thread-pools) | `ThreadPoolExecutor` 核心参数、任务调度流程、拒绝策略与生产踩坑 |
| [Java ThreadLocal](/notes/java-backend/threadlocal) | 线程隔离原理、`ThreadLocalMap` 弱引用与内存泄漏、跨线程上下文传递 |
| [Java synchronized](/notes/java-backend/synchronized) | 对象头 Mark Word、偏向/轻量级/重量级锁升级、`ObjectMonitor` 与锁优化 |
| [Java Lock](/notes/java-backend/java-lock) | AQS 同步队列、`ReentrantLock`、读写锁 `ReadWriteLock` 与 `Condition` |
| [Java 并发深度](/notes/java-backend/java-concurrency) | JMM 与 happens-before、内存屏障、`volatile`、CAS、`LongAdder`、`CompletableFuture` |

### Java 设计模式

| 笔记 | 核心内容 |
| --- | --- |
| [Java 设计模式实战](/notes/java-backend/design-patterns) | 高频设计模式的结构拆解与在 Spring、JDK 及业务代码中的落地 |

### Spring 地基

| 笔记 | 核心内容 |
| --- | --- |
| [Spring IoC / DI](/notes/java-backend/spring-ioc-di) | 容器抽象、`BeanDefinition`、依赖注入方式与作用域 |
| [Spring AOP](/notes/java-backend/spring-aop) | JDK 动态代理 vs CGLIB、切点表达式、通知链与执行顺序 |
| [Spring Boot 自动配置](/notes/java-backend/spring-boot-autoconfig) | `@EnableAutoConfiguration`、条件装配注解与自定义 Starter |
| [Bean 生命周期与循环依赖](/notes/java-backend/spring-bean-lifecycle) | 实例化/属性填充/初始化全链路、后置处理器与三级缓存破循环依赖 |
| [Spring MVC 请求链路](/notes/java-backend/spring-mvc-request-flow) | `DispatcherServlet` 分发、`HandlerMapping`、参数解析与消息转换 |
| [配置与 Profile](/notes/java-backend/config-profiles) | 多环境配置隔离、属性源加载优先级与 `@ConfigurationProperties` |

### 基础工程与安全

| 笔记 | 核心内容 |
| --- | --- |
| [Spring Boot 项目骨架](/notes/java-backend/spring-boot-template) | 模块目录结构、基础依赖组织与工程起步规范 |
| [Java 后端分层与 DTO](/notes/java-backend/layering-dto) | Controller / Service / Mapper 职责边界与 DO/DTO/VO 对象转换 |
| [接口设计](/notes/java-backend/api-design-template) | REST 风格规范、统一响应包裹、分页、版本演进与幂等设计 |
| [Bean Validation 参数校验](/notes/java-backend/bean-validation) | JSR-380 校验注解、嵌套与分组校验、全局校验异常捕获 |
| [统一异常与错误码](/notes/java-backend/exception-error-code) | 业务异常 vs 系统异常分层、错误码体系与 `@RestControllerAdvice` |
| [日志 traceId 与审计](/notes/java-backend/logging-trace-audit) | SLF4J MDC 透传、全链路 TraceId 染色与关键操作审计日志 |
| [Maven 依赖管理](/notes/java-backend/maven-dependency-management) | 依赖传递仲裁、BOM 对齐与冲突排查手段 |
| [过滤器与拦截器](/notes/java-backend/filter-interceptor) | Servlet `Filter`、Spring `HandlerInterceptor` 与 AOP 的拦截时机对比 |
| [问题排查](/notes/java-backend/troubleshooting-template) | 线上 CPU/内存/死锁/慢接口排障思路与常用诊断命令 |
| [JWT 鉴权](/notes/java-backend/jwt-auth) | Header/Payload/Signature 结构、双 Token 刷新与撤销安全边界 |

### 数据访问

| 笔记 | 核心内容 |
| --- | --- |
| [MyBatis 核心地基](/notes/java-backend/mybatis-core) | `SqlSession`、`Executor`、Mapper 动态代理与一二级缓存机制 |
| [MyBatis 动态 SQL](/notes/java-backend/mybatis-xml-dynamic-sql) | XML 动态标签拼装、`#{}` 与 `${}` 注入边界及批量操作 |
| [MyBatis-Plus](/notes/java-backend/mybatis-plus) | `BaseMapper`、`LambdaQueryWrapper`、物理分页与乐观锁插件 |
| [Flyway 数据库迁移](/notes/java-backend/flyway) | 版本化 SQL 命名、`flyway_schema_history` 校验与多人协作规范 |

### 事务与一致性

| 笔记 | 核心内容 |
| --- | --- |
| [Spring 事务回滚](/notes/java-backend/transactional-rollback) | 默认回滚规则、受检与非受检异常、嵌套回滚标记 |
| [Spring 事务传播行为](/notes/java-backend/transaction-propagation) | `REQUIRED`、`REQUIRES_NEW`、`NESTED` 等七种传播机制详解 |
| [事务失效场景](/notes/java-backend/transaction-failure-scenarios) | 同类自调用、异常被吞、非 `public` 方法、引擎不支持等八大坑 |
| [事务与外部副作用](/notes/java-backend/transaction-outbox-side-effects) | 本地事务与远程调用/MQ 解耦、`afterCommit` 与本地消息表 Outbox |
| [转账与订单一致性案例](/notes/java-backend/transfer-order-consistency-case) | 并发扣款防超扣、状态机条件更新、幂等键与离线对账 |

### 项目案例与微服务组件

| 笔记 | 核心内容 |
| --- | --- |
| [商品详情缓存案例](/notes/java-backend/product-detail-cache-case) | 缓存穿透/击穿/雪崩防护与数据库缓存双写一致性 |
| [登录鉴权案例](/notes/java-backend/user-login-auth-case) | 密码加盐哈希、Token 签发校验、拦截器上下文注入全流程 |
| [订单超时关闭](/notes/java-backend/order-timeout-close) | 延迟消息 + 扫表兜底、状态机防并发支付冲突与幂等释放库存 |
| [OpenFeign](/notes/java-backend/openfeign) | 声明式 HTTP 代理、超时重试配置、`RequestInterceptor` 与熔断 |
| [Protobuf](/notes/java-backend/protobuf) | 二进制 Varint/TLV 编码原理、字段编号与前后向兼容演进 |
| [gRPC](/notes/java-backend/grpc) | HTTP/2 多路复用、Stub 生成、四种流模式、Deadline 与状态码 |
| [Netty](/notes/java-backend/netty) | Reactor 线程模型、编解码、`ByteBuf` 与心跳（系统深入见 [Netty 专题](/notes/netty/)） |
| [Nacos](/notes/java-backend/nacos) | 服务注册发现、心跳健康检查、动态配置推拉与 CP/AP 架构 |
| [Sentinel](/notes/java-backend/sentinel) | 滑动窗口限流、熔断降级状态机、热点参数保护与规则持久化 |

## 推荐阅读路径

如果语言底子还在夯实阶段，建议先走 [Java 常用集合](/notes/java-backend/java-collections) 和 [Java 并发深度](/notes/java-backend/java-concurrency)，把内存模型、CAS 与常用容器摸透，再顺次深入 [线程池](/notes/java-backend/java-thread-pools)、[synchronized](/notes/java-backend/synchronized)、[Lock](/notes/java-backend/java-lock) 和 [ThreadLocal](/notes/java-backend/threadlocal)。

随后进入 Spring 核心，按 [IoC / DI](/notes/java-backend/spring-ioc-di) -> [Bean 生命周期](/notes/java-backend/spring-bean-lifecycle) -> [AOP](/notes/java-backend/spring-aop) -> [自动配置](/notes/java-backend/spring-boot-autoconfig) -> [MVC 请求链路](/notes/java-backend/spring-mvc-request-flow) 的顺序打通框架脉络，再结合 [项目骨架](/notes/java-backend/spring-boot-template) 与 [MyBatis 核心地基](/notes/java-backend/mybatis-core) 补齐日常业务开发基本功。最后重点啃下 [事务与一致性](/notes/java-backend/transactional-rollback) 系列以及三个综合案例和微服务组件。

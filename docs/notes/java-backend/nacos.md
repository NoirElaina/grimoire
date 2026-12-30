---
title: Nacos 使用笔记
sidebarTitle: Nacos
---

# Nacos 使用笔记

微服务拆开之后，最先冒出来的两个基础设施问题是：服务实例的 IP 和端口总在变，调用方怎么找到它；以及几十个服务的配置散落在各自仓库里，改一个超时时间或开关难道要全部重新打包发版？Nacos 把**服务注册与发现（Naming Service）**和**动态配置中心（Config Service）**收进同一套组件里，既省去了维护 Eureka 加 Spring Cloud Config 两套集群的运维成本，也在 Spring Cloud Alibaba 生态里成了事实标准。

## 版本对齐与依赖接入

接入 Nacos 最容易在第一天就踩坑的地方不是业务代码，而是版本矩阵。Spring Boot、Spring Cloud、Spring Cloud Alibaba 和 Nacos Server 四者之间存在严格的兼容边界，尤其是 Spring Boot 3.x 全面迁到 Jakarta EE 后，老版本 `bootstrap.yml` 的自动加载链路已被废弃。上线前先核对官方发布说明里的四方版本组合，再在父 POM 里用 `spring-cloud-alibaba-dependencies` 的 BOM 统一锁定版本，具体做法可以配合 [Maven 依赖管理](./maven-dependency-management.md) 一并治理。

在子模块里，服务注册与配置中心对应两个独立的 starter，按需引入即可：

```xml
<dependencies>
  <!-- 服务注册与发现：自动装配 NacosServiceRegistry 与 NacosDiscoveryClient -->
  <dependency>
    <groupId>com.alibaba.cloud</groupId>
    <artifactId>spring-cloud-starter-alibaba-nacos-discovery</artifactId>
  </dependency>

  <!-- 动态配置中心：自动装配 NacosConfigManager 与 ConfigDataLocationResolver -->
  <dependency>
    <groupId>com.alibaba.cloud</groupId>
    <artifactId>spring-cloud-starter-alibaba-nacos-config</artifactId>
  </dependency>

  <!-- 客户端负载均衡：Spring Cloud 2020+ 移除 Ribbon 后，配合 OpenFeign 必须显式引入 -->
  <dependency>
    <groupId>org.springframework.cloud</groupId>
    <artifactId>spring-cloud-starter-loadbalancer</artifactId>
  </dependency>
</dependencies>
```

这里有三个核心装配角色值得拆开看：

- `NacosServiceRegistry`：实现 Spring Cloud Commons 的 `ServiceRegistry` 接口，在应用启动并触发 `WebServerInitializedEvent` 后，调用底层 `NamingService.registerInstance()` 将当前实例的 IP、端口、集群名与元数据推送给 Nacos Server；应用优雅停机时再执行 `deregisterInstance()` 主动摘流。
- `NacosDiscoveryClient`：实现 `DiscoveryClient` 接口，负责拉取并缓存目标服务的健康实例列表。Spring Cloud LoadBalancer 内部的 `DiscoveryClientServiceInstanceListSupplier` 正是通过它拿到候选节点，再执行轮询或自定义路由策略。
- `NacosConfigDataLocationResolver`：在 Spring Boot 2.4+ 引入的 `ConfigData` 机制里接管 `spring.config.import` 解析，让应用在创建主 `ApplicationContext` 之前就把远程 YAML/Properties 拉回本地 `Environment`，彻底告别了需要额外引入 `spring-cloud-starter-bootstrap` 的老套路。

## 配置模型：Namespace、Group 与 DataId

Nacos 用三层坐标定位一份配置，如果项目初期没定好命名规范，后期多环境、多业务线混在一起会非常难清理：

<NoteTree :nodes="[
  {
    name: 'Namespace（命名空间）',
    tag: '环境隔离',
    note: '强隔离边界，dev / test / staging / prod 各建一个，填 UUID 而非显示名；跨命名空间既不互通配置也不互通服务发现',
    children: [
      {
        name: 'Group（分组）',
        tag: '业务域 / 公共域',
        note: '默认 DEFAULT_GROUP 放当前应用专属配置；跨服务共享的中间件配置统一放 COMMON_GROUP',
        children: [
          { name: '{app}.yml', tag: '应用主配置', note: '如 order-service.yml，放本服务的端口、线程池、开关等基础配置' },
          { name: '{app}-{module}.yml', tag: '按模块拆分', note: '如 order-service-mq.yml，避免单文件膨胀到上千行难以 Review' },
          { name: 'common-{module}.yml', tag: '公共配置', note: '如 common-redis.yml、common-datasource.yml，统一收敛共性连接参数' }
        ]
      }
    ]
  }
]" />

在 Spring Cloud Alibaba 2025.x 及现代 Spring Boot 项目里，优先在 `application.yml` 中使用 `spring.config.import` 显式声明要拉取的远程配置，而不是退回旧版 `bootstrap.yml`：

```yaml
spring:
  application:
    name: order-service
  cloud:
    nacos:
      server-addr: ${NACOS_SERVER_ADDR:127.0.0.1:8848}
      username: ${NACOS_USERNAME:}
      password: ${NACOS_PASSWORD:}
      discovery:
        namespace: ${NACOS_NAMESPACE:dev}
        group: DEFAULT_GROUP
        metadata:
          version: v1
          zone: hangzhou-a
      config:
        namespace: ${NACOS_NAMESPACE:dev}
        group: DEFAULT_GROUP
        file-extension: yml
  config:
    import:
      - optional:nacos:common-redis.yml?group=COMMON_GROUP&refreshEnabled=false
      - optional:nacos:${spring.application.name}.yml?group=DEFAULT_GROUP&refreshEnabled=true
```

这里的几个细节直接决定了线上能不能平稳启动：

1. `optional:` 前缀决定了“远程配置不存在时是否允许启动”。对于可选的公共扩展文件，加上 `optional:` 可以防止本地开发连不上测试环境 Nacos 时直接起不来；但核心生产配置建议去掉 `optional:`，做到缺配置即快速失败（Fail-Fast）。
2. `?group=` 与 `?refreshEnabled=` 可以精确到单文件粒度。数据库 URL、Redis 集群地址这类改了也必须重建连接池的静态基础设施参数，设成 `refreshEnabled=false` 可以避免误操作触发全量 Bean 重建；而业务限流阈值、降级开关、灰度白名单则保留 `refreshEnabled=true`。
3. 账号密码、数据库密钥、签名私钥绝不要明文写进 Git 仓库，也不要直接裸放在无权限控制的公共命名空间里，应通过环境变量注入或对接 KMS/Vault，环境分层思路可结合 [配置与多环境管理](./config-profiles.md) 一起看。

## 动态刷新的底层机制与常见坑

Nacos 2.x 已经把配置监听与服务心跳从 1.x 的 HTTP 短轮询/长轮询全面升级为 **gRPC 双向长连接**（默认端口为 `server-addr` 端口 + 1000，即 `9848`）。当你在控制台发布新配置时，客户端并不会等下一次定时拉取，而是沿着 gRPC 推送通道立刻收到变更事件：

<NoteFlow :steps="[
  { title: '控制台发布变更', tag: 'Server', desc: 'Nacos Server 持久化新配置并计算最新 MD5，向订阅该 DataId 的客户端 gRPC 连接推送 ConfigChangeNotifyRequest。' },
  { title: '客户端拉取并比对', tag: 'ConfigService', desc: 'NacosConfigService 收到通知后拉取最新内容，更新本地 failover/snapshot 缓存并触发注册的 Listener 回调。' },
  { title: '刷新 Spring Environment', tag: 'ContextRefresher', desc: 'NacosContextRefresher 发布 RefreshEvent，Spring Cloud 重新构建 PropertySources 并广播 EnvironmentChangeEvent。' },
  { title: '重新绑定目标 Bean', tag: 'Binder / Proxy', desc: 'ConfigurationPropertiesRebinder 重新绑定 @ConfigurationProperties Bean；@RefreshScope 销毁旧代理目标并在下次访问时重建。' }
]" />

理解了这条链路，就能避开日常开发里最常踩的刷新坑：

- **首选 `@ConfigurationProperties` 而不是到处贴 `@RefreshScope`**：`@ConfigurationProperties` 标注的配置类在收到 `EnvironmentChangeEvent` 时，会由 `ConfigurationPropertiesRebinder` 销毁并重新绑定属性，结构清晰且支持 JSR-303 校验（配合 `@Validated`）。如果只是为了读几个开关值，把一个 `@Service` 贴上 `@RefreshScope` 反而很危险——`@RefreshScope` 底层基于 CGLIB 动态代理和 `GenericScope` 缓存，刷新时会直接销毁并重建整个目标 Bean。如果这个 Bean 里持有了线程池、连接池、本地缓存或 `@Scheduled` 定时任务，重建过程很容易导致线程泄漏或任务失联。
- **`@Value` 不配合 `@RefreshScope` 不会自动更新**：`AutowiredAnnotationBeanPostProcessor` 只在 Bean 初始化阶段解析一次 `@Value` 占位符，后续 `Environment` 变了也不会回头改字段值。
- **区分“可热更”与“需重启”**：日志级别、业务开关、白名单、超时阈值适合热更；数据源连接参数、序列化协议、线程池核心架构变更则应通过滚动发布生效，不要指望热更把底层连接池无缝切换掉。

## 服务注册、元数据路由与多网卡排障

在服务发现侧，Nacos 2.x 默认将临时实例（`ephemeral = true`）绑定在 gRPC 长连接上：连接不断就代表实例健康，连接断开后服务端在超时窗口内自动剔除节点，再通过推送机制通知所有订阅方更新本地 `ServiceInfo` 缓存。即使 Nacos Server 短暂抖动，客户端本地快照文件也能兜底支撑已拉取过的路由表继续转发流量。

在容器化或宿主机多网卡环境（Docker、VPN、虚拟网卡并存）下，服务注册最常见的问题是 **Nacos 控制台里显示的 IP 是内网虚拟地址（比如 `172.17.0.1`），导致其他节点调不通**。这是因为 `InetUtils` 自动探测网卡时可能选错优先级。解决办法是在部署配置里显式指定：

```yaml
spring:
  cloud:
    nacos:
      discovery:
        ip: ${POD_IP:${HOST_IP:}} # K8s 中通过 Downward API 注入 Pod IP
        port: ${server.port}
    inetutils:
      ignored-interfaces:
        - docker0
        - veth.*
      preferred-networks:
        - 10.0.
        - 192.168.
```

利用 `discovery.metadata` 可以低成本实现灰度发布与同机房优先路由：给实例打上 `version: canary` 或 `zone: hangzhou-a` 标签后，在调用方通过自定义的 Spring Cloud LoadBalancer `ReactorServiceInstanceLoadBalancer` 读取请求头里的灰度标识，优先筛选 `metadata.get("version")` 匹配的实例列表；若没有命中，再降级回落到基线版本节点。

## 观测端点与 Kubernetes 探针边界

接入 Spring Boot Actuator 后，可以暴露 `/actuator/nacosconfig` 和 `/actuator/nacosdiscovery` 两个端点，用于线上快速核对当前实例到底加载了哪些 `DataId`、最后一次刷新时间是什么、注册到 Nacos 的实际 IP 和元数据是否符合预期。生产环境记得把 Actuator 端口与业务端口隔离，或加上严格的鉴权保护，不要直接暴露到公网。

::: warning 不要把 Nacos 健康检查绑死到 K8s Liveness Probe
如果把 `management.health.nacos.enabled=true` 直接纳入 Kubernetes 的 **livenessProbe**，一旦 Nacos Server 集群出现短暂网络闪断，K8s 会误判所有业务 Pod 已经死掉并批量重启，瞬间把一次注册中心抖动放大成全站雪崩。正确的做法是让 livenessProbe 只检查 JVM 进程自身存活，而客户端本地缓存足以扛过 Nacos 短暂不可用的窗口。
:::

日常把服务注册进 Nacos 之后，服务之间的声明式调用通常交给 [OpenFeign](./openfeign.md) 或 [gRPC](./grpc.md)，流控与熔断规则则可以通过 Nacos 持久化推送给 [Sentinel](./sentinel.md)，几块拼在一起才构成完整的微服务治理闭环。

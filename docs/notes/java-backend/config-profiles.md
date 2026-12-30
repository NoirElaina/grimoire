---
title: Spring Boot 配置文件与 Profile
sidebarTitle: 配置与 Profile
---

# Spring Boot 配置文件与 Profile

配置管理远不只是把数据库地址和端口号塞进 `application.yml`。在真实的多环境工程里，真正容易出事故的往往是：本地配置不小心盖掉了生产参数、密钥明文被提交进了 Git 仓库、线上启动到一半才因为少配一个 JWT 密钥报错，或者接了配置中心却搞不清为什么改了配置没生效。把底层的 `Environment` 与 `PropertySource` 加载机制理顺，这些问题就会迎刃而解。

## 底层机制：`Environment` 与有序 `PropertySource`

Spring 将来自命令行、环境变量、JVM 系统属性、YAML 文件和配置中心的零散配置，全部统一抽象为 `Environment` 接口。它内部维护着一个 **`MutablePropertySources` 有序列表**，每一个配置来源都会被包装成一个 `PropertySource` 按优先级插进列表：

<NoteTree :nodes="[
  {
    name: 'Environment (StandardServletEnvironment)',
    tag: '配置总入口',
    note: 'getProperty(key) 按顺序从头遍历，第一个命中即返回',
    children: [
      { name: '1. 命令行参数', tag: '最高优先级', note: '例如 --server.port=8081' },
      { name: '2. SPRING_APPLICATION_JSON', note: '通过环境变量或系统属性注入的内联 JSON' },
      { name: '3. JVM 系统属性', note: '启动参数 -Dspring.profiles.active=prod' },
      { name: '4. 操作系统环境变量', note: '如 MYSQL_PASSWORD、SPRING_PROFILES_ACTIVE' },
      { name: '5. application-{profile}.yml', note: 'jar 包外部（同级目录或 config/）高于 jar 包内部' },
      { name: '6. application.yml', note: '公共基线配置，同样是外部高于内部' },
      { name: '7. @PropertySource 与默认属性', tag: '最低优先级', note: '代码内声明的兜底默认值' }
    ]
  }
]" />

Spring Boot 2.4+ 启动时由 `ConfigDataEnvironmentPostProcessor`（取代了早期的 `ConfigFileApplicationListener`）负责加载 `application.yml` 及对应 Profile 的配置文件并排序插入列表。理解了**“先命中先返回，而非物理覆盖”**这条机制，就能立刻推出两个极其关键的工程结论：

- **生产切换配置靠外部注入，不靠改代码重新打包**：命令行参数和操作系统环境变量永远排在 jar 包内 `application-prod.yml` 前面，Docker Compose 或 Kubernetes 只需注入环境变量即可无痛切换环境。
- **外部配置文件高于内部**：把修改后的 `application.yml` 放在 jar 包同级的 `config/` 目录下，无需重新编译打包就能临时覆盖内置参数。

## 多环境 Profile 激活与 `@Profile` 条件装配

常规项目按 `application.yml`（公共配置）+ `application-local.yml`（本机开发）+ `application-prod.yml`（生产占位符）拆分。激活环境的方式包括启动参数 `--spring.profiles.active=prod` 或环境变量 `SPRING_PROFILES_ACTIVE=prod`。另外区分两个概念：`spring.profiles.active` 用于指定主激活环境，`spring.profiles.include` 用于追加附带生效的分组配置；在 Spring Boot 2.4+ 中，也可以用 `---` 在单个 YAML 文件内划分多文档块，配合 `spring.config.activate.on-profile: prod` 控制生效环境。

在 Java 代码里，如果想让本地环境走 Mock 支付客户端、生产环境走真实支付客户端，可以用 `@Profile` 控制 Bean 注册：

```java
@Configuration
public class PayConfig {

    @Bean
    @Profile("prod")
    public PaymentClient realPaymentClient() {
        return new RealPaymentClient();
    }

    @Bean
    @Profile({"local", "dev"})
    public PaymentClient mockPaymentClient() {
        return new MockPaymentClient();
    }
}
```

`@Profile` 底层就是 `@Conditional(ProfileCondition.class)`，容器解析 `BeanDefinition` 时若发现当前激活的 Profile 不匹配，该 Bean 压根不会被注册。它与 [Spring Boot 自动配置](/notes/java-backend/spring-boot-autoconfig) 中常用的 `@ConditionalOnProperty` 的区别在于：前者按“环境名”粗粒度切换，后者按“具体配置项开关值”细粒度控制，后者在通用组件里更灵活。

## `@Value` 与 `@ConfigurationProperties` 的取舍

读取单个零散配置可以用 `@Value("${flashmart.jwt.secret}")`（底层依靠 `PropertySourcesPlaceholderConfigurer` 解析占位符），但只要属于同一业务模块的一组配置，**强烈推荐使用强类型的 `@ConfigurationProperties`**：

```java
@Validated
@ConfigurationProperties(prefix = "flashmart.jwt")
public record JwtProperties(
    @NotBlank String secret,
    @NotNull Duration accessTokenTtl,
    @NotNull Duration refreshTokenTtl
) {}
```

配合启动类上的 `@ConfigurationPropertiesScan`，Spring 会通过 `ConfigurationPropertiesBindingPostProcessor` 在初始化阶段完成批量绑定，并自动将 `30m`、`7d` 这类人性化单位转换成 `java.time.Duration`。两者的核心差异如下：

| 对比维度 | `@Value` | `@ConfigurationProperties` |
| --- | --- | --- |
| 绑定粒度 | 单个字段 | 一整组同前缀配置对象（支持 Java `record` 不可变绑定） |
| 松散绑定（Relaxed Binding） | 不支持 | **支持**（`access-token-ttl`、`accessTokenTtl`、`ACCESS_TOKEN_TTL` 自动等价映射） |
| JSR-303 启动期校验 | 不支持 | 配合 `@Validated`，缺漏或非法配置在**启动期直接失败** |
| SpEL 表达式 | 支持 | 不支持 |

正因为 `@ConfigurationProperties` 支持松散绑定，环境变量 `FLASHMART_JWT_ACCESS_TOKEN_TTL` 才能无缝绑定到 Java 字段 `accessTokenTtl`；而加上 `@Validated` 之后，如果生产环境忘了注入 `JWT_SECRET`，应用在启动阶段就会立刻报错退出，把隐患拦截在发版期而不是等到第一个用户登录时才炸雷。

## 敏感信息红线、命名规范与配置中心演进

写配置文件时要守住三条硬纪律：

1. **绝不把真实生产密钥提交进 Git**：数据库生产密码、Redis 密码、JWT Secret、第三方支付私钥、短信与 OSS AccessKey，仓库里的 `application-prod.yml` 只能写占位符（如 `secret: ${JWT_SECRET}`），本地开发用不入库的 `.env` 或仅放示例值的 `application-local.yml`。
2. **配置命名带系统前缀与单位语义**：像 `flashmart.order.pay-timeout: 30m`、`flashmart.cache.product-detail-ttl: 10m` 一眼就能看出归属模块和单位；不要写 `timeout: 30`、`cacheTime: 10` 这种谁也不知道是秒还是分钟的裸名字。
3. **区分 `local` / `dev` / `prod` 差异**：绝不能让生产环境继承本地的 `DEBUG` 日志、本地默认密码或敞开的 Swagger 文档。上线前建议写一个极简的 `ApplicationRunner` 打印当前激活的 `environment.getActiveProfiles()`（严禁打印密码与 Token），同时生产环境慎开 `/actuator/env`，防止暴露全部配置项。

接入 [Nacos](/notes/java-backend/nacos) 或 Apollo 配置中心时，注意区分新老两代加载方式：Spring Cloud 2020 之前的老项目依赖 `bootstrap.yml` + `spring-cloud-starter-bootstrap` 启动引导上下文；**Spring Boot 2.4+ 官方推荐直接在 `application.yml` 中使用 `spring.config.import`**（例如 `spring.config.import: "nacos:flashmart-${spring.profiles.active}.yml"`），由统一的 ConfigData 机制加载。接入前提前约定好 `namespace`（隔离环境）、`group`（隔离业务域）、`dataId` 命名规范以及生产变更审批流。

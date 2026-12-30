---
title: Spring Boot 项目骨架
sidebarTitle: Spring Boot 项目骨架
---

# Spring Boot 项目骨架

搭一个新 Spring Boot 后端服务时，最忌讳一上来就堆满几十个 starter 依赖，然后把 Controller、Entity、异常捕获和硬编码配置糊成一团。先把最小依赖、模块包结构、环境配置隔离、统一返回与异常拦截、链路追踪和健康检查这几根承重柱立稳，后面加再多业务模块都不会散架。

## 克制地引入最小依赖

Web 服务的起点不需要花哨，四个核心 starter 足以跑起标准 HTTP 骨架：

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-validation</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

项目没用到的中间件千万不要提前塞进 `pom.xml`。Spring Boot 是依赖驱动自动配置的，多引一个没配好的 `spring-boot-starter-data-redis` 或 `spring-boot-starter-security`，就会凭空多出几十个自动配置类和默认拦截器。等到真正落地对应能力时，再按需引入数据库（`spring-boot-starter-jdbc`、`mybatis-plus-spring-boot3-starter`）、Redis（`spring-boot-starter-data-redis`）、安全（`spring-boot-starter-security`）或接口文档（`springdoc-openapi-starter-webmvc-ui`）。

## 包结构组织与启动类克制

单模块小 demo 可以直接按技术分层平铺（`controller` / `service` / `mapper` / `entity` / `dto` / `vo`），但只要业务模块超过三四个，平铺结构很快就会导致一个 `controller` 包下挤满几十个类，改一个订单需求得在五六个目录之间来回横跳。更经得起迭代的组织方式是**“公共底座 + 按业务模块优先划分，模块内部再分层”**：

<NoteTree :nodes="[
  {
    name: 'com.example.mall',
    tag: '根包（启动类所在包）',
    children: [
      { name: 'MallApplication.java', note: '保持极简，仅负责启动容器' },
      {
        name: 'common/',
        tag: '公共契约与基础拦截',
        children: [
          { name: 'api/', note: 'ApiResult 等统一响应封装' },
          { name: 'error/', note: 'ErrorCode 错误码枚举' },
          { name: 'exception/', note: 'BizException 与 GlobalExceptionHandler' },
          { name: 'web/', note: 'TraceIdFilter、拦截器与上下文 Holder' }
        ]
      },
      { name: 'config/', tag: '全局配置类', note: 'Redis、Jackson、线程池、Swagger 等 @Bean 装配' },
      {
        name: 'user/ & order/',
        tag: '业务模块（高内聚）',
        note: '每个模块内部独立维护 controller / service / mapper / entity / dto / vo / converter'
      }
    ]
  }
]" />

主启动类 `MallApplication` 一定要保持干净，只留 `@SpringBootApplication` 和 `SpringApplication.run(...)`。不要往启动类里塞业务初始化代码、零散的 `@Bean` 方法、一堆 `@EnableXxx` 注解或静态工具方法。如果需要在应用启动就绪后执行一次缓存预热、字典加载或关键配置自检，应当抽成独立的 `ApplicationRunner` 实现类：

```java
@Component
public class StartupChecker implements ApplicationRunner {

    @Override
    public void run(ApplicationArguments args) {
        // 执行必要配置校验、热点缓存预热或基础字典加载
    }
}
```

## 多环境配置拆法与敏感信息边界

配置文件按“公共基线 + 环境覆盖”拆分：`application.yml` 存放应用名、端口、上下文路径和默认激活环境等公共配置；`application-dev.yml` 存放本地数据库地址和模块级 `debug` 日志；`application-prod.yml` 则**绝不硬编码任何真实密码或密钥**，一律用 `${DB_URL}`、`${DB_USERNAME}`、`${DB_PASSWORD}` 这类占位符从环境变量、配置中心（Nacos/Apollo）或密钥管理系统注入，日志级别收紧到 `info`。线上切换环境通过启动参数（`--spring.profiles.active=prod`）或环境变量控制，做到“换环境只换配置，绝不改代码”。更细致的多环境配置优先级与外部化加载规则见 [Spring Boot 配置文件与 Profile](/notes/java-backend/config-profiles)。

## 统一响应、参数校验与全局异常闭环

后端骨架最能体现工程规范的，是把**统一返回、入参校验、业务异常、全局兜底**四件事串成一条无缝闭环。

统一响应载体可以用 Java `record` 定义为不可变的 `ApiResult<T>`，包含 `code`、`message`、`data` 和 `traceId` 四个字段。无论成功还是失败都带上当前请求的 `traceId`，用户截图报错时开发立刻就能精准捞出对应日志。同时要留好例外出口：文件下载流、SSE 流式推送和第三方支付回调接口不要强行包裹这层 JSON。

入口参数校验严格区分两层职责（详细机制见 [Bean Validation 参数校验](/notes/java-backend/bean-validation)）：
- **格式与边界校验**放在 Request DTO 的约束注解上（如 `@NotBlank`、`@Size`、`@Pattern`），在 Controller 参数前加 `@Valid` 自动触发，并将请求对象转为内部的 Command 对象（`request.toCommand()`）传给 Service，隔离 Web 协议层与领域层。
- **有状态的业务规则校验**（如手机号是否已注册、库存是否充足、订单状态是否允许支付）放在 Service 层，校验不通过时直接抛出携带 `ErrorCode` 枚举的 `BizException`。

最后通过 `@RestControllerAdvice` 标注的 `GlobalExceptionHandler` 收口所有异常（详见 [统一异常与错误码](/notes/java-backend/exception-error-code)）：

```java
@RestControllerAdvice
public class GlobalExceptionHandler {

    @ExceptionHandler(BizException.class)
    public ApiResult<Void> handleBizException(BizException exception) {
        ErrorCode errorCode = exception.errorCode();
        return ApiResult.fail(errorCode.code(), errorCode.message());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ApiResult<Void> handleValidException(MethodArgumentNotValidException exception) {
        String message = exception.getBindingResult().getFieldErrors().stream()
            .findFirst()
            .map(DefaultMessageSourceResolvable::getDefaultMessage)
            .orElse(ErrorCode.PARAM_INVALID.message());
        return ApiResult.fail(ErrorCode.PARAM_INVALID.code(), message);
    }

    @ExceptionHandler(Exception.class)
    public ApiResult<Void> handleException(Exception exception) {
        log.error("unhandled exception, traceId={}", TraceId.get(), exception);
        return ApiResult.fail(ErrorCode.SYSTEM_ERROR.code(), ErrorCode.SYSTEM_ERROR.message());
    }
}
```

这里最关键的安全底线是：兜底的 `Exception.class` 处理器必须在服务端打印完整堆栈日志，但返回给前端的永远只能是脱敏后的通用提示（如 `COMMON_999` /“系统繁忙，请稍后再试”），绝不能把数据库表名、SQL 报错或 Java 堆栈直接暴露到响应体里。

## Service 层职责边界

Service 层是承载核心业务语义的地方，而不是 Mapper 的无脑透传层。标准的写操作入口应当显式划定事务边界（`@Transactional(rollbackFor = Exception.class)`），在方法内完成业务校验、状态机流转、多表协作以及领域事件或 MQ 发送入口：

```java
@Service
public class UserServiceImpl implements UserService {

    private final UserMapper userMapper;

    public UserServiceImpl(UserMapper userMapper) {
        this.userMapper = userMapper;
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public Long createUser(CreateUserCommand command) {
        if (userMapper.countByMobile(command.mobile()) > 0) {
            throw new BizException(ErrorCode.USER_MOBILE_EXISTS);
        }
        UserEntity user = UserEntity.create(command.username(), command.mobile());
        userMapper.insert(user);
        return user.getId();
    }
}
```

反过来，HTTP 请求头解析、`HttpServletRequest`/`HttpServletResponse` 对象、原生 SQL 拼接以及纯前端展示用的字段拼装，都不应该渗透进 Service 层。

## `traceId` 链路日志与 Actuator 健康探活

为了在并发日志里把同一条请求的所有输出串起来，在最外层的 Servlet Filter 中继承 `OncePerRequestFilter` 实现 `TraceIdFilter`：优先透传上游网关传来的 `X-Trace-Id` 请求头，没有则生成 32 位 UUID；写入 SLF4J 的 `MDC` 并回写响应头，最后务必在 `finally` 中 `MDC.remove("traceId")` 防止 Tomcat 线程池复用引发串日志（完整原理见 [过滤器与拦截器](/notes/java-backend/filter-interceptor)）。在配置文件里加上 `logging.pattern.level=%5p [traceId:%X{traceId}]`，所有日志行就会自动带上链路标识。

健康检查方面，`spring-boot-starter-actuator` 默认功能强大，但也容易成为安全漏勺。生产环境应遵循最小暴露原则：

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health,info
  endpoint:
    health:
      show-details: never
```

`/actuator/health` 供 Nginx 或 Kubernetes 探活即可，`show-details: never` 避免向外部泄漏磁盘空间、数据库版本或中间件连接细节。如果监控体系需要采集 `metrics`、`prometheus`、`env` 或 `configprops`，必须隔离到独立管理端口、限制仅内网访问并加上严格鉴权；同时任何自定义 `HealthIndicator` 都只能做毫秒级轻量探活，绝不能在探活接口里执行重型查询。

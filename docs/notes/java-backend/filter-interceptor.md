---
title: 过滤器与拦截器
sidebarTitle: 过滤器与拦截器
---

# 过滤器与拦截器

在 Spring Web 项目里，Filter（过滤器）、Interceptor（拦截器）和 AOP（切面）看起来都能“在请求前后插一段逻辑”，新手经常拿它们互相乱替：有人把鉴权写在拦截器里，有人把读请求体写在 AOP 里，结果不是漏拦了静态资源，就是抛了异常没被全局异常处理器接住。其实只要理清它们分别属于哪一层、由谁驱动、能拿到什么上下文，选型和排查瞬间就透亮了。

## 洋葱模型：三者在请求链路中的嵌套关系

从外向内看，一条 HTTP 请求穿过整个后端服务时，就像剥洋葱一样逐层进入、再逐层回弹：

<NoteTree :nodes="[
  {
    name: 'Servlet Filter Chain (过滤器链)',
    tag: 'Servlet 规范 · Tomcat 驱动',
    note: '在 DispatcherServlet 之外，掌握最原始的 HttpServletRequest / Response',
    children: [
      {
        name: 'DispatcherServlet (Spring MVC 入口)',
        tag: '前端控制器',
        note: '经 HandlerMapping 定位具体 Controller 方法与拦截器链',
        children: [
          {
            name: 'HandlerInterceptor (拦截器链)',
            tag: 'Spring MVC 驱动',
            note: '能拿到 HandlerMethod，执行 preHandle / postHandle / afterCompletion',
            children: [
              {
                name: 'Spring AOP Proxy (动态代理切面)',
                tag: '拦截器链 ReflectiveMethodInvocation',
                note: '包裹具体 Spring Bean 方法，能拿到已解析的 Java 入参、返回值与异常',
                children: [
                  { name: 'Controller / Service 目标方法', tag: '核心业务执行' }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
]" />

把这三层放在一张对比表里，各自的边界一目了然：

| 对比维度 | `Filter`（过滤器） | `HandlerInterceptor`（拦截器） | Spring AOP（切面） |
| --- | --- | --- | --- |
| 所属规范与驱动者 | Servlet 规范，由 Tomcat 等 Servlet 容器驱动 | Spring MVC 体系，由 `DispatcherServlet.doDispatch` 驱动 | Spring Core 动态代理，由代理对象调用方法时触发 |
| 作用范围 | 所有进入容器的 HTTP 请求（含静态资源、错误转发） | 仅经过 `DispatcherServlet` 映射成功的 MVC 请求 | 任意 Spring 托管 Bean 的方法调用（不限于 Web 层） |
| 能拿到的信息 | 原始 `ServletRequest` / `ServletResponse`（报文、流、Header） | `HttpServletRequest` / `Response` + `HandlerMethod`（方法与注解） | 目标对象、方法签名、**已反序列化好的 Java 入参**、返回值、异常 |
| 拿不到的信息 | 不知道请求将路由到哪个 Controller 方法 | 拿不到已完成反序列化的 Java 入参对象（参数解析在 `preHandle` 之后） | 不直接接触原始 HTTP 报文与 Servlet 流 |
| 典型工程用途 | `traceId`、编码、CORS、访问日志、Spring Security 鉴权 | 登录/租户上下文补充、基于方法注解的轻量校验、接口耗时 | 声明式事务、方法级缓存/限流、业务操作审计日志 |

## Filter 底层机制：递归责任链与 `OncePerRequestFilter`

`jakarta.servlet.Filter` 的核心只有一个 `doFilter(ServletRequest req, ServletResponse resp, FilterChain chain)` 方法。多个 Filter 串成一条责任链，关键在于 `chain.doFilter(req, resp)`——它本质上是一个**递归调用栈**：

```text
FilterA 前置 ──▶ FilterB 前置 ──▶ DispatcherServlet 处理 ──▶ FilterB 后置 ──▶ FilterA 后置
```

这就带来两条硬规则：第一，除非明确要截断请求并自己写出响应，否则必须调用 `chain.doFilter()` 把控制权交下去；第二，凡是需要在响应结束后执行的清理动作（比如清理 `MDC`、计算总耗时），必须写在 `chain.doFilter()` 之后的 `finally` 块里。

在实际 Spring 项目里，自定义 Filter 强烈建议继承 **`OncePerRequestFilter`** 而不是直接实现 `Filter`。因为在一个 HTTP 请求生命周期内，容器内部可能发生 `forward`（如转发到 `/error` 页面）、`include` 或异步 `AsyncContext` 派发，普通 Filter 会被重复触发多次。`OncePerRequestFilter` 会在 `HttpServletRequest` 上打一个专属 attribute 标记，每次进入先检查是否已经执行过，保证同一外部请求只执行一次。

### 实战一：最外层 `TraceIdFilter`

`traceId` 一定要放在最外层的 Filter（`Ordered.HIGHEST_PRECEDENCE`），而不是拦截器。这样哪怕请求在 Spring Security 鉴权阶段就被拦下来报错，日志里照样带着完整的 `traceId`：

```java
public class TraceIdFilter extends OncePerRequestFilter {

    private static final String TRACE_ID = "traceId";

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain filterChain) throws ServletException, IOException {
        String traceId = Optional.ofNullable(request.getHeader("X-Trace-Id"))
            .filter(StringUtils::hasText)
            .orElse(UUID.randomUUID().toString().replace("-", ""));

        MDC.put(TRACE_ID, traceId);
        response.setHeader("X-Trace-Id", traceId);
        try {
            filterChain.doFilter(request, response);
        } finally {
            MDC.remove(TRACE_ID); // MDC 底层是 ThreadLocal，Tomcat 线程复用必须清理
        }
    }
}
```

### 实战二：记录请求体的 `AccessLogFilter`

HTTP 请求体的输入流 `InputStream` 默认**只能读取一次**。如果在 Filter 里直接把流读空打印日志，请求流到 Controller 的 `@RequestBody` 时就会直接报 `Required request body is missing`。正确做法是用 Spring 提供的 `ContentCachingRequestWrapper` 和 `ContentCachingResponseWrapper` 把请求与响应包一层，缓存读写过的字节数组，并在 `finally` 里务必调用 `responseWrapper.copyBodyToResponse()` 把缓存的响应体真正刷回给客户端（漏掉这行会导致前端收到空响应体）。同时注意生产环境要对密码、Token、手机号脱敏，并排除大文件上传/下载路径，防止撑爆堆内存。

## Interceptor 底层机制：三大回调与多拦截器执行顺序

`HandlerInterceptor` 挂在 `HandlerExecutionChain` 上，由 `DispatcherServlet.doDispatch()` 在三个固定时机主动回调（参见 [Spring MVC 请求链路](/notes/java-backend/spring-mvc-request-flow)）：

- **`preHandle`**：Controller 执行**前**触发，返回 `true` 放行，返回 `false` 立即中断链路。
- **`postHandle`**：Controller 执行**后**、视图渲染**前**触发，适合修改 `ModelAndView`（前后端分离的纯 JSON 接口基本用不到）。
- **`afterCompletion`**：整个请求彻底完成（包括视图渲染完成或中途抛出异常）后触发，是清理 `ThreadLocal` 上下文和统计完整耗时的唯一安全位置。

当容器注册了 A、B、C 三个拦截器时，执行顺序呈严格的栈式对称：**`preHandle` 按 A → B → C 正序执行，`postHandle` 和 `afterCompletion` 按 C → B → A 逆序执行**。并且有一条极其重要的异常与中断保障规则：**只要某个拦截器的 `preHandle` 返回过 `true`，它的 `afterCompletion` 就一定会逆序回调**；如果 `A.preHandle=true`、`B.preHandle=true`、`C.preHandle=false` 中断了请求，那么 Controller 和所有 `postHandle` 都不执行，但会逆序回调 `B.afterCompletion` 和 `A.afterCompletion`（不回调失败的 C），确保前面已经申请的上下文资源绝不泄漏。

### 拦截器实战：租户上下文与基于注解的接口幂等

注册拦截器时，通过 `WebMvcConfigurer.addInterceptors()` 显式指定顺序（`.order(...)`）并务必通过 `.excludePathPatterns("/auth/**", "/actuator/**", "/swagger-ui/**", "/v3/api-docs/**")` 放行公开接口与探活端点。在 `TenantInterceptor` 里，`preHandle` 解析 `X-Tenant-Id` 写入 `TenantContext`，并在 `afterCompletion` 中调用 `TenantContext.clear()` 防止线程池串租户（详见 [Java ThreadLocal](/notes/java-backend/threadlocal)）。

得益于拦截器能拿到 `Object handler`，我们可以判断 `if (handler instanceof HandlerMethod handlerMethod)`（先排除静态资源请求），然后直接通过 `handlerMethod.getMethodAnnotation(Idempotent.class)` 读取方法上的自定义注解，结合 `Idempotency-Key` 请求头与 Redis 原子占位实现轻量级接口防重提交。不过要清醒认识它的定位：拦截器只是第一道流量闸门，核心资金与订单幂等最终仍要靠数据库唯一约束与状态机条件更新兜底。

## 与 Spring Security 的协作与避坑

很多团队喜欢自己写一个 `AuthInterceptor` 做 JWT 校验，这在架构上是反模式：Interceptor 位置太靠后，静态资源、错误转发和非 MVC 端点都覆盖不到。**认证与授权应当统一交由 Spring Security 的 Filter Chain（核心是 `FilterChainProxy`）在 Servlet 层就挡住**。

把自定义 `JwtAuthenticationFilter` 加入 `SecurityFilterChain`（通过 `.addFilterBefore(jwtFilter, UsernamePasswordAuthenticationFilter.class)`）时，有一个非常隐蔽的坑：**如果你的 `JwtAuthenticationFilter` 类上贴了 `@Component`，Spring Boot 会自动把它注册成全局 Servlet Filter，结果它在普通 Servlet Filter 链里跑一次，进到 Spring Security 链里又跑一次！** 解决办法是显式声明一个禁用的 `FilterRegistrationBean`，只让它在 Security 链里生效：

```java
@Bean
public FilterRegistrationBean<JwtAuthenticationFilter> jwtFilterRegistration(JwtAuthenticationFilter filter) {
    FilterRegistrationBean<JwtAuthenticationFilter> registration = new FilterRegistrationBean<>(filter);
    registration.setEnabled(false); // 禁止作为普通 Servlet Filter 重复注册
    return registration;
}
```

## 异常处理边界与推荐编排顺序

最后要盯紧一个排查高频坑：**Interceptor 内部抛出的异常处于 `DispatcherServlet` 内部，可以被 `@RestControllerAdvice` 统一接住；而 Filter 抛出的异常在 MVC 之外，`@RestControllerAdvice` 完全管不到**。因此在 Filter 里遇到业务或鉴权失败，要么在 `catch` 块里直接通过 `response.getWriter()` 写出统一格式的 JSON 响应，要么注入 `HandlerExceptionResolver` 手动转发给 Spring MVC 的异常处理体系。

在真实项目中，不要让过滤器和拦截器的先后顺序靠“碰巧能跑”来维持，应当用 `order` 显式固化这套由外到内的标准编排：

- **Filter 层（由外到内）**：`1. TraceIdFilter` → `2. RequestWrapper / AccessLogFilter` → `3. Spring Security FilterChain`。
- **Interceptor 层（`preHandle` 正序）**：`1. 用户/租户上下文补充` → `2. 轻量幂等/注解检查` → `3. 接口耗时统计`。

凡涉及复杂数据权限、事务边界或方法入参审计的逻辑，都不要硬塞进拦截器，直接交给 Service 层或 [Spring AOP](/notes/java-backend/spring-aop) 处理。

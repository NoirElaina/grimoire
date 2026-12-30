---
title: Spring MVC 请求链路
sidebarTitle: Spring MVC 请求链路
---

# Spring MVC 请求链路

很多开发者平时写 `@RestController` 和 `@PostMapping` 非常熟练，但一旦线上遇到莫名其妙的 404、415、`LocalDateTime` 反序列化失败、拦截器没生效，或者 `@RestControllerAdvice` 没接住异常，排查起来就开始抓瞎。要彻底打通 Web 层的调试能力，必须把一条 HTTP 请求从进入 Tomcat 到写出 JSON 响应的完整链路、核心调度器 `DispatcherServlet.doDispatch()` 以及背后的九大策略组件装进脑子里。

## 一条 HTTP 请求的完整旅程

Spring MVC 采用经典的**前端控制器（Front Controller）模式**：所有匹配的 HTTP 请求先汇入唯一的入口 `DispatcherServlet`，再由它协调各个专职组件完成路由、拦截、参数绑定、方法调用、序列化和异常兜底。

<NoteFlow :steps="[
  {
    title: '1. 网关与 Servlet 容器过滤层',
    tag: 'Nginx -> Tomcat -> Filter',
    desc: '请求经反向代理到达 Tomcat，首先穿过 Servlet 规范的 Filter 责任链（处理编码、CORS、traceId、Spring Security 鉴权），此时尚未进入 Spring MVC。'
  },
  {
    title: '2. 前端控制器路由查找',
    tag: 'DispatcherServlet -> HandlerMapping',
    desc: 'DispatcherServlet 调用 getHandler()，通过 RequestMappingHandlerMapping 匹配目标 Controller 方法，并组装出包含目标 Handler 和拦截器列表的 HandlerExecutionChain。'
  },
  {
    title: '3. 拦截器前置放行',
    tag: 'HandlerInterceptor.preHandle()',
    desc: '按注册顺序正序执行拦截器的 preHandle()；任意一个返回 false 即中断流程，不进入 Controller。'
  },
  {
    title: '4. 适配器调用 Controller',
    tag: 'HandlerAdapter -> ArgumentResolver -> Controller -> Service',
    desc: 'RequestMappingHandlerAdapter 借助 HandlerMethodArgumentResolver 与 HttpMessageConverter 完成参数解析与 JSON 反序列化，反射调用 Controller（触发 AOP 与 Service）。'
  },
  {
    title: '5. 返回值序列化与增强',
    tag: 'ReturnValueHandler -> ResponseBodyAdvice -> HttpMessageConverter',
    desc: 'HandlerMethodReturnValueHandler 接管返回值，经过 ResponseBodyAdvice 统一包装，再由 Jackson HttpMessageConverter 序列化为 JSON 写入响应流。'
  },
  {
    title: '6. 后置收尾与异常兜底',
    tag: 'postHandle / HandlerExceptionResolver / afterCompletion / Filter',
    desc: '逆序执行 postHandle；若链路抛出异常则交由 HandlerExceptionResolver（@RestControllerAdvice）处理；最终逆序回调 afterCompletion 清理资源并沿 Filter 链回弹返回客户端。'
  }
]" />

## 心脏源码：`DispatcherServlet.doDispatch()` 与九大组件

打开 `DispatcherServlet.doDispatch()`，整个调度骨架非常清晰：

```java
protected void doDispatch(HttpServletRequest request, HttpServletResponse response) {
    // 1. 查找目标 Handler 与拦截器链，找不到则触发 noHandlerFound（默认 404）
    HandlerExecutionChain mappedHandler = getHandler(request);
    if (mappedHandler == null) { noHandlerFound(request, response); return; }

    // 2. 根据 Handler 类型找到对应的适配器（解耦不同风格的 Controller）
    HandlerAdapter ha = getHandlerAdapter(mappedHandler.getHandler());

    // 3. 正序执行前置拦截器
    if (!mappedHandler.applyPreHandle(request, response)) return;

    // 4. 真正执行目标方法（参数解析 + 校验 + 反射调用 + 返回值处理）
    ModelAndView mv = ha.handle(request, response, mappedHandler.getHandler());

    // 5. 逆序执行后置拦截器（视图渲染前）
    mappedHandler.applyPostHandle(request, response, mv);

    // 6. 统一处理视图渲染、异常解析与 afterCompletion 回调
    processDispatchResult(request, response, mappedHandler, mv, dispatchException);
}
```

支撑这段调度代码的，是 `DispatcherServlet` 在初始化阶段（`initStrategies()`）装配好的九大策略组件，日常开发和排查最高频的是其中七类：

| 核心组件 | 职责定位 | 现代 Spring Boot 主流实现 |
| --- | --- | --- |
| `HandlerMapping` | 将请求 URL、HTTP 方法、请求头映射到具体 Handler | `RequestMappingHandlerMapping` |
| `HandlerAdapter` | 屏蔽不同 Handler 形态差异，负责实际调用 | `RequestMappingHandlerAdapter` |
| `HandlerExceptionResolver` | 捕获处理 `doDispatch` 内部抛出的异常 | `ExceptionHandlerExceptionResolver` |
| `ViewResolver` | 将逻辑视图名解析为物理视图（前后端分离项目极少用到） | `InternalResourceViewResolver` |
| `MultipartResolver` | 解析 `multipart/form-data` 文件上传请求 | `StandardServletMultipartResolver` |
| `LocaleResolver` | 解析客户端区域与语言设置（国际化） | `AcceptHeaderLocaleResolver` |
| `ThemeResolver` / `RequestToViewNameTranslator` / `FlashMapManager` | 主题切换、默认视图名推断、重定向 Flash 属性传递 | 传统服务端渲染场景使用 |

## 路由映射、参数解析与 `HttpMessageConverter`

### `HandlerMapping` 与 404 排查

容器启动时，`RequestMappingHandlerMapping` 会扫描所有 `@Controller` / `@RestController` 中的 `@RequestMapping` 注解，把路径模式、HTTP 方法、消耗/产出媒体类型封装成 `RequestMappingInfo` 注册进路由表。当请求命中失败进入 `noHandlerFound` 返回 404 时，按这六个点逐一核对通常一分钟就能定位：URL 拼写、HTTP 方法是否匹配、Controller 是否落在 `@ComponentScan` 扫描路径下、类与方法上的 `@RequestMapping` 拼接是否多/少斜杠、`server.servlet.context-path` 是否添加了统一前缀，以及 Nginx / API 网关是否做过路径重写（`rewrite`）。

### `HandlerMethodArgumentResolver` 参数解析链

进入 `RequestMappingHandlerAdapter.handle()` 后，框架会遍历内置的 `HandlerMethodArgumentResolver` 列表，为 Controller 方法的每一个参数寻找 `supportsParameter()` 返回 `true` 的解析器：

| 参数注解 | 底层解析器 | 数据来源 |
| --- | --- | --- |
| `@PathVariable` | `PathVariableMethodArgumentResolver` | URL 路径模板变量（如 `/products/{id}`） |
| `@RequestParam` | `RequestParamMethodArgumentResolver` | Query 查询串或 Form 表单字段 |
| `@RequestBody` | `RequestResponseBodyMethodProcessor` | HTTP 请求体（JSON/XML） |
| `@RequestHeader` | `RequestHeaderMethodArgumentResolver` | HTTP 请求头（如 `Authorization`） |
| `@CookieValue` | `ServletCookieValueMethodArgumentResolver` | 请求携带的 Cookie |

写接口入参时要避开几个经典低级坑：不要在 `GET` 请求里强塞 `@RequestBody`（大量网关、代理和前端库会直接丢弃 GET body）；JSON 字段名和 DTO 字段名大小写要对齐；发 JSON 时前端必须带 `Content-Type: application/json`；非必传数字参数尽量用包装类型（`Integer`/`Long`）而不是基本类型（`int`/`long`），防止缺参时直接绑定报错。

### `HttpMessageConverter` 序列化引擎

`@RequestBody` 的反序列化与 `@ResponseBody`（`@RestController` 默认组合了 `@ResponseBody`）的序列化，都不是 Controller 自己干的，而是委托给了 `HttpMessageConverter` 链。JSON 场景下核心实现是 `MappingJackson2HttpMessageConverter`（底层驱动 Jackson `ObjectMapper`），它根据请求头 `Content-Type`、响应期望头 `Accept` 以及 Java 方法的入参/返回类型挑选合适的转换器。

因此，但凡遇到 `LocalDateTime` 格式错乱、前端传字符串后端数字字段解析失败、枚举反序列化异常、对象双向关联导致 JSON 循环引用死循环，根因全在 Jackson `ObjectMapper` 配置上。应当在 `application.yml`（如设置 `spring.jackson.time-zone: Asia/Shanghai` 和 `date-format`）或全局 `Jackson2ObjectMapperBuilderCustomizer` 中统一收口，切忌在每个 Controller 里手工格式化日期。

## 返回值增强、拦截器与异常处理边界

方法执行完毕后，返回值交给 `HandlerMethodReturnValueHandler` 处理。如果想在所有接口写出 JSON 之前自动套一层统一的 `ApiResult`，可以实现 `ResponseBodyAdvice<Object>` 并标注 `@RestControllerAdvice`：

```java
@RestControllerAdvice
public class ApiResponseAdvice implements ResponseBodyAdvice<Object> {

    @Override
    public boolean supports(MethodParameter returnType, Class converterType) {
        return true; // 生产中可按包路径或自定义 @RawResponse 注解精确过滤
    }

    @Override
    public Object beforeBodyWrite(Object body, MethodParameter returnType, MediaType contentType,
                                  Class converterType, ServerHttpRequest request, ServerHttpResponse response) {
        if (body instanceof ApiResult) return body;
        return ApiResult.success(body);
    }
}
```

但务必注意**文件下载（`ResponseEntity<Resource>`）、SSE 流式推送和第三方平台回调**绝不能被强行包成 `ApiResult`，否则会直接破坏二进制流或外部协议格式。

在横切拦截与异常捕获方面，必须划清 **`Filter` 与 `Interceptor` / `@RestControllerAdvice` 的内外边界**（深度对比见 [过滤器与拦截器](/notes/java-backend/filter-interceptor)）：`Filter` 运行在 Servlet 容器层、`DispatcherServlet` 之外，适合尽早注入 `traceId`、处理 CORS 和安全过滤；`Interceptor` 运行在 `doDispatch()` 内部，能直接拿到 `HandlerMethod` 读取方法注解，适合做上下文补充和接口统计。多个拦截器的 `preHandle` 正序执行、`postHandle` 与 `afterCompletion` 逆序执行，且只要某个 `preHandle` 返回过 `true`，即便后续抛出异常，它的 `afterCompletion` 也保证会被回调。

同样地，`@RestControllerAdvice` 背后的 `ExceptionHandlerExceptionResolver` 是在 `doDispatch()` 的 `processDispatchResult` 阶段生效的，因此**它只能捕获进入 `DispatcherServlet` 之后的异常**。如果 `Filter` 里抛了异常，`@RestControllerAdvice` 根本接不住，必须由 Filter 自己写出错误响应或交给容器的 `/error` 端点兜底。

## 常见 HTTP 状态码快速定位表

线上联调遇到非 200 状态码，直接按链路倒推定位：

| HTTP 状态码 | 发生环节与高频排查方向 |
| --- | --- |
| **404 Not Found** | `HandlerMapping` 未命中：检查 URL、HTTP 方法、Controller 扫描、`context-path`、Nginx 路由重写 |
| **400 Bad Request** | 参数绑定或校验失败：检查 JSON 语法、字段类型不匹配、`@Valid` 校验未通过、必传 `@RequestParam` 缺失 |
| **405 Method Not Allowed** | URL 路径匹配成功，但 HTTP 方法不对（例如接口是 `@PostMapping`，前端发了 `GET`） |
| **415 Unsupported Media Type** | `HttpMessageConverter` 无法匹配请求 `Content-Type`（常见于漏传 `application/json`） |
| **500 Internal Server Error** | 服务端未捕获异常：查看业务空指针、SQL 报错、下游超时或全局异常处理器遗漏 |

最后牢记一条分层铁律：Controller 的全部职责就是“接参数、触发 `@Valid` 校验、调 Service、返回结果”。不要在 Controller 里开事务、直接调 Mapper 查库、堆砌 `try-catch` 或拼装复杂状态机。

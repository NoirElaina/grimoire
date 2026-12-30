---
title: 日志 traceId 与审计日志
sidebarTitle: 日志 traceId 与审计
---

# 日志 traceId 与审计日志

线上出了故障，翻开日志一看满屏都是“创建订单成功”“系统异常”，既不知道是谁发的请求，也不知道同一笔下单跨了哪几个方法、卡在哪个下游，这种日志打得再多也是噪音。好的日志体系只需要回答清楚五个问题：**谁在什么时候请求了什么、中间状态怎么变、最终结果和耗时如何、失败根因在哪、以及能不能用一根 `traceId` 把整条链路串起来。**

## 日志级别分级与反模式

SLF4J / Logback 的四个常用级别各自承担明确语义，混用会让监控告警迅速麻木：

| 级别 | 适用场景 | 典型反例 |
| --- | --- | --- |
| `DEBUG` | 本地联调、SQL 参数、复杂分支变量，生产默认关闭 | 生产长期全量开 `DEBUG` 打爆磁盘 I/O |
| `INFO` | 应用启动摘要、核心业务动作（建单、支付回调、状态变更）及关键 ID | 只打一句“创建订单成功”却不带 `orderId` 和 `userId` |
| `WARN` | 可恢复异常、下游超时重试、限流降级、兜底分支触发 | 把下游偶发超时全打成 `ERROR` 导致半夜反复误告警 |
| `ERROR` | 未知系统异常、数据不一致、不可自动恢复的任务失败 | 把参数校验失败、未登录、库存不足这类正常业务拦截打成 `ERROR` |

## 基于 Filter 与 MDC 的全链路 `traceId`

没有 `traceId` 时，用户反馈“刚才下单报错了”，你只能在一秒几百条并发日志里大海捞针；有了 `traceId` 之后，错误响应体里直接返回 `"traceId": "0f9d7e9b6d28458a"`，去日志平台按 `traceId=0f9d7e9b6d28458a` 一搜，从入口网关到 Service 再到异常栈的所有日志瞬间串成一条线。

底层依赖的是 SLF4J 提供的 **MDC（Mapped Diagnostic Context）**——本质上是绑定在当前工作线程上的 `ThreadLocal<Map<String, String>>`。我们在 Servlet 过滤器链的最前端注册一个高优先级 `TraceIdFilter`（执行顺序详见 [过滤器与拦截器](./filter-interceptor.md)）：

```java
public class TraceIdFilter implements Filter {

    public static final String TRACE_ID = "traceId";

    @Override
    public void doFilter(ServletRequest servletRequest,
                         ServletResponse servletResponse,
                         FilterChain chain) throws IOException, ServletException {
        HttpServletRequest request = (HttpServletRequest) servletRequest;
        HttpServletResponse response = (HttpServletResponse) servletResponse;

        // 优先复用网关或上游微服务透传的 X-Trace-Id，缺失时本地生成
        String traceId = request.getHeader("X-Trace-Id");
        if (!StringUtils.hasText(traceId)) {
            traceId = UUID.randomUUID().toString().replace("-", "");
        }

        MDC.put(TRACE_ID, traceId);
        response.setHeader("X-Trace-Id", traceId);
        try {
            chain.doFilter(servletRequest, servletResponse);
        } finally {
            // 必须在 finally 清理，防止 Tomcat 线程复用把上一个请求的 traceId 串给下一个请求
            MDC.remove(TRACE_ID);
        }
    }
}
```

通过 `FilterRegistrationBean` 把它的顺序设为 `Ordered.HIGHEST_PRECEDENCE`，确保鉴权失败、参数绑定失败甚至 404 请求都能带上同一个 `traceId`。接着在 `application.yml` 里通过 `%X{traceId:-}` 把 MDC 变量注入日志模板：

```yaml
logging:
  pattern:
    level: "%5p [traceId:%X{traceId:-}]"
```

这样每一条日志都会自动带上 `[traceId:0f9d7e9b6d28458a]`。生产微服务体系还可以直接接入 Spring Boot 3+ 内置的 **Micrometer Tracing**（对接 OpenTelemetry / Zipkin），自动接管 `traceId` / `spanId` 的生成与跨进程透传；在学习或轻量项目里，先亲手写一遍 MDC 过滤器能把底层原理摸得最透。

### 异步线程池里为什么会丢 `traceId`

因为 MDC 底层是 `ThreadLocal`，一旦你在主请求线程里把任务丢给 `@Async` 或自定义 `ThreadPoolTaskExecutor`，子线程里读到的 `MDC.get("traceId")` 就是 `null`。解决办法是给线程池配置 Spring 提供的 `TaskDecorator`，在主线程提交任务的瞬间拷贝一份上下文快照，进入子线程后装填，跑完后在 `finally` 中清空：

```java
public class MdcTaskDecorator implements TaskDecorator {

    @Override
    public Runnable decorate(Runnable runnable) {
        Map<String, String> contextMap = MDC.getCopyOfContextMap();
        return () -> {
            if (contextMap != null) {
                MDC.setContextMap(contextMap);
            }
            try {
                runnable.run();
            } finally {
                MDC.clear();
            }
        };
    }
}

@Bean
public ThreadPoolTaskExecutor applicationTaskExecutor() {
    ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
    executor.setCorePoolSize(8);
    executor.setMaxPoolSize(16);
    executor.setQueueCapacity(200);
    executor.setTaskDecorator(new MdcTaskDecorator());
    return executor;
}
```

跨服务调用时，再通过 OpenFeign 的 `RequestInterceptor` 或 gRPC 的 `ClientInterceptor` 把 `MDC.get("traceId")` 放进 `X-Trace-Id` 请求头，整条分布式链路就彻底打通了。

## 请求摘要日志、业务日志与异常日志规范

- **请求入口摘要（`AccessLogFilter`）**：在 `finally` 块里记录 `method`、`uri`、状态码、`costMs` 和客户端 IP，方便统计慢接口。**绝对不要把原始请求体和敏感 Header 整段打进日志**——密码、Authorization Token、完整手机号、身份证号、银行卡号和支付密钥都必须严禁落盘或先脱敏。
- **结构化业务日志**：使用 `key=value` 占位符格式，写清**业务动作、核心 ID、状态与金额/结果**，便于 ELK / Loki 做字段检索：
  ```java
  log.info("order created, orderId={}, orderNo={}, userId={}, amount={}",
      order.getId(), order.getOrderNo(), userId, order.getPayAmount());
  log.info("payment callback received, orderNo={}, channel={}, channelTradeNo={}, status={}",
      callback.orderNo(), callback.channel(), callback.channelTradeNo(), callback.status());
  ```
- **异常日志收口到全局处理器**：不要在 DAO、Service、Controller 每层都 `catch` 住打一遍 `log.error` 再往上抛，那样同一个错误会在日志里刷出三份重复堆栈。统一由 `@RestControllerAdvice` 收口（参见 [异常与错误码设计](./exception-error-code.md)）：对可预期的 `BizException` 只打一行 `INFO`（不打堆栈），对未捕获的系统 `Exception` 打一次带完整堆栈的 `ERROR`。

## 审计日志：面向合规与追责的“不可篡改流水”

应用运行日志是给研发排障看的（往往保留 7~30 天就会滚动清理），而**审计日志（Audit Log）**是给安全、合规和业务追责看的，必须持久化到数据库或专用审计存储中，回答“**哪个操作人，在什么时间，对哪个业务对象做了什么敏感动作，结果如何，变更前后的差异是什么**”。

典型的审计触发点包括：登录成功与失败、修改密码、修改用户角色与权限、后台改价、审核商品、批量导出数据以及删除关键业务数据。表设计上用 `trace_id` 与应用日志打通，用联合索引支撑按操作人时间线回溯：

```sql
CREATE TABLE audit_log (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    trace_id VARCHAR(64) NOT NULL,
    operator_id BIGINT NULL,
    operator_type VARCHAR(32) NOT NULL,
    action VARCHAR(64) NOT NULL,
    target_type VARCHAR(64) NOT NULL,
    target_id VARCHAR(64) NULL,
    result VARCHAR(32) NOT NULL,
    detail_json JSON NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_audit_log_trace_id (trace_id),
    INDEX idx_audit_log_operator_time (operator_id, created_at)
);
```

写入审计日志时要守住四条工程边界：第一，从 `MDC.get("traceId")` 取出链路 ID 一并落库，出事时能直接从审计记录反查完整请求日志；第二，高敏操作**即使执行失败（如越权尝试、多次错密登录）也要落审计记录**；第三，`detail_json` 里记录变更前后字段差异前必须先脱敏，绝不存明文密码和密钥；第四，审计表在权限和代码层都应坚持**只追加（Append-Only）**，不允许业务接口随意 `UPDATE` 或 `DELETE`。

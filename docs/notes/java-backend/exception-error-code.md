---
title: 统一异常与错误码
sidebarTitle: 统一异常与错误码
---

# 统一异常与错误码

一个后端服务好不好维护、前后端联调顺不顺畅，看它的异常处理和错误码设计就能猜个八九不离十。好的错误体系需要同时服务三类人：**前端拿到稳定的错误码就能写分支交互，值班开发拿到 `traceId` 和分级的日志就能瞬间定位根因，外部调用方永远看不到裸露的内部堆栈**。

## 统一响应结构与错误码契约

接口响应通常收口为不可变的 `ApiResult<T>` 结构，无论成功还是失败，都携带 `code`、`message`、`data` 和当前链路 `traceId`：

```java
public record ApiResult<T>(
    String code,
    String message,
    T data,
    String traceId
) {
    public static <T> ApiResult<T> success(T data) {
        return new ApiResult<>("SUCCESS", "成功", data, TraceId.current());
    }

    public static ApiResult<Void> fail(ErrorCode errorCode) {
        return new ApiResult<>(errorCode.code(), errorCode.message(), null, TraceId.current());
    }

    public static ApiResult<Void> fail(ErrorCode errorCode, String message) {
        return new ApiResult<>(errorCode.code(), message, null, TraceId.current());
    }
}
```

对于文件流下载、SSE 事件推送以及第三方支付平台的固定协议回调，应当保留不套 `ApiResult` 的原生输出通道。

错误码统一收拢在 `ErrorCode` 枚举中，避免魔法字符串散落在各个 Service 里。命名上推荐使用**带模块前缀、见名知意的语义化字符串码**（如 `PARAM_INVALID`、`UNAUTHORIZED`、`USER_DISABLED`、`ORDER_NOT_FOUND`、`ORDER_STATUS_INVALID`、`STOCK_NOT_ENOUGH`、`COUPON_EXPIRED`、`SYSTEM_ERROR`），或者严格按业务号段划分的数字码（如 `10xxxx` 通用参数、`20xxxx` 用户、`30xxxx` 订单），切忌出现 `ERROR_001`、`FAIL`、`BAD` 这类毫无信息量的编码。

围绕错误码有一条必须死守的前后端契约：**`message` 提示文案可以随产品优化随时微调，但 `code` 一旦发布并被前端或外部调用方依赖，就绝不能随意改名**；前端所有分支跳转（比如跳登录页、刷新订单状态、弹库存不足提示）一律只认 `code`，绝不拿中文 `message` 做 `if` 字符串匹配。

## 业务异常 `BizException` 与全局收口

Service 层遇到可预期的业务校验失败时，不要通过返回 `false`、`null` 或魔法数字让 Controller 去猜到底哪里出了错，而是直接抛出继承自 `RuntimeException` 的自定义业务异常 `BizException`：

```java
public class BizException extends RuntimeException {

    private final ErrorCode errorCode;

    public BizException(ErrorCode errorCode) {
        super(errorCode.message());
        this.errorCode = errorCode;
    }

    public BizException(ErrorCode errorCode, String message) {
        super(message);
        this.errorCode = errorCode;
    }

    public ErrorCode getErrorCode() {
        return errorCode;
    }
}
```

继承 `RuntimeException`（非受检异常）有两个关键好处：一是调用链上无需层层声明 `throws`，二是 Spring 声明式事务默认对 `RuntimeException` 自动触发回滚。

所有从 Controller 向上冒出的异常，统一交由 `@RestControllerAdvice` 标注的 `GlobalExceptionHandler` 分级处理（底层由 `ExceptionHandlerExceptionResolver` 驱动，参见 [Spring MVC 请求链路](/notes/java-backend/spring-mvc-request-flow)）：

```java
@RestControllerAdvice
public class GlobalExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(GlobalExceptionHandler.class);

    @ExceptionHandler(BizException.class)
    public ApiResult<Void> handleBizException(BizException ex) {
        return ApiResult.fail(ex.getErrorCode(), ex.getMessage());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ApiResult<Void> handleValidationException(MethodArgumentNotValidException ex) {
        String message = ex.getBindingResult().getFieldErrors().stream()
            .findFirst()
            .map(FieldError::getDefaultMessage)
            .orElse("参数错误");
        return ApiResult.fail(ErrorCode.PARAM_INVALID, message);
    }

    @ExceptionHandler(Exception.class)
    public ApiResult<Void> handleException(Exception ex) {
        log.error("unhandled exception", ex);
        return ApiResult.fail(ErrorCode.SYSTEM_ERROR);
    }
}
```

这样写完之后，**Controller 里绝不应该再出现满屏重复的 `try-catch`**。如果在 Controller 里手动 `catch (Exception ex)` 返回错误，不仅代码极其冗余，还会破坏全局日志格式，甚至掩盖真实根因。

## HTTP 状态码策略与日志分级纪律

在对外返回错误时，关于 HTTP 状态码通常有两种工程风格：

- **业务统一返回 HTTP 200**：所有业务失败都在 JSON 体的 `code` 字段表达。优点是前端 HTTP 拦截器处理极简，不会触发浏览器控制台大面积标红；缺点是网关、APM 监控和负载指标无法直接通过 HTTP 状态码区分业务失败与成功。
- **语义化 HTTP 状态码表达大类**：参数错误回 `400`、未登录回 `401`、无权限回 `403`、资源不存在回 `404`、限流回 `429`、服务端未知崩溃回 `500`，同时响应体里依然携带细粒度业务 `code`。RESTful 对外开放平台和大型生产微服务通常倾向这种更标准的做法。

与状态码同样重要的是**异常日志的分级纪律**。线上告警之所以经常变成“狼来了”，最常见的原因就是把所有可预期的业务失败全打成了 `log.error`：

| 异常类别 | 典型例子 | 推荐日志级别 | 原因说明 |
| --- | --- | --- | --- |
| 参数格式错误 / 未登录 | 手机号非法、Token 过期 | 不打或 `debug` | 属于客户端常规输入或会话过期，非服务端故障 |
| 预期业务状态拒绝 | 库存不足、订单已支付、优惠券已领完 | `info` 或不打 | 正常业务规则拦截，海量并发下打 `error` 会彻底淹没真实告警 |
| 外部依赖抖动 | 下游 RPC 超时、第三方接口限流 | `warn` | 需要关注依赖健康度并配合重试/熔断指标观测 |
| 基础设施与代码缺陷 | 数据库连接异常、`NullPointerException`、未知 `Exception` | **`error` + 完整堆栈** | 真正的系统缺陷，必须触发值班告警并立刻排查 |

服务端记下完整堆栈的同时，返回给前端的未知异常一律折叠为 `SYSTEM_ERROR`，严禁将堆栈信息、SQL 语句或内部类名吐给客户端。

## 事务场景下切忌吞掉异常

异常设计还直接关系到数据一致性。在标注了 `@Transactional(rollbackFor = Exception.class)` 的方法里，Spring 的事务切面是靠“捕获从目标方法抛出的异常”来决定回滚的（详见 [Spring 事务回滚规则](/notes/java-backend/transactional-rollback) 与 [Spring 事务失效场景](/notes/java-backend/transaction-failure-scenarios)）。如果你在事务方法内部写了一个 `try { orderMapper.insert(order); } catch (Exception ex) { log.error("...", ex); }` 却没有把异常重新抛出，事务拦截器就会误以为方法执行成功并把前半段 SQL 直接提交进数据库，留下半残脏数据。如果确实需要在事务内捕获异常做补偿或记录日志，务必在 `catch` 块末尾重新抛出，或显式调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()` 标记回滚。

在多人协作的项目里，把核心错误码、默认提示文案、触发场景和前端预期处理动作整理成一张活文档（或从枚举自动生成进 OpenAPI 文档）同步给客户端团队，能省掉大量“这个报错前端该弹窗还是跳登录”的来回沟通成本。

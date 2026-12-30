---
title: 接口设计
sidebarTitle: 接口设计
---

# 接口设计

很多人写新需求时习惯一上来就建 Controller、敲 `@PostMapping`，结果写到一半才发现入参缺字段、分页格式和隔壁模块不统一、排序直接拼 SQL 留了注入漏洞、重复点击还会下出两张订单。接口设计本质上不是“给路径起个好听的名字”，而是**在写第一行代码前，把前后端与调用方之间的通信契约——资源、参数、返回、错误、权限与幂等——彻底钉死**。

## 资源导向的 URL 与 HTTP 方法语义

RESTful 的核心不是教条，而是让任何人光看 URL 和 HTTP 动词就能猜出接口在干什么。优先使用**复数名词表达资源**，用 HTTP 方法表达动作：

| HTTP 方法 | 标准语义 | 路径示例 | 协议级幂等性 |
| --- | --- | --- | --- |
| `GET` | 查询资源或列表（严禁产生业务写入） | `GET /users`、`GET /users/{userId}` | 幂等 |
| `POST` | 创建新资源或触发非 CRUD 动作 | `POST /users`、`POST /orders/{orderId}/cancel` | 通常非幂等 |
| `PUT` | 客户端提交完整对象做整体替换 | `PUT /users/{userId}` | 幂等 |
| `PATCH` | 局部更新指定字段 | `PATCH /users/{userId}` | 视实现而定 |
| `DELETE` | 删除资源（即使底层是逻辑删除也用 `DELETE`） | `DELETE /users/{userId}` | 幂等 |

避免出现 `POST /createUser`、`GET /user/getById` 这类动词大杂烩。对于取消订单、发起支付、确认收货这类无法硬套 CRUD 的业务状态流转，挂在具体资源下方作为子资源动作（如 `POST /orders/{orderId}/confirm-receipt`）是最自然清晰的折中。

请求参数的归位同样要克制统一：**路径参数**只放资源唯一标识（`/users/10001`）；**Query 参数**放筛选、分页与排序（`?status=PAID&pageNo=1&pageSize=20`）；**JSON Body** 放创建或修改的复杂结构；**Header** 放横切元信息（如 `Authorization: Bearer <token>`、`X-Trace-Id`、`Idempotency-Key`）。

## DTO / VO 隔离与统一响应契约

无论项目多小，都**绝不能让数据库 `Entity` 直接穿过 Controller 暴露给前端**（完整的分层建模思路见 [Java 后端分层与 DTO](/notes/java-backend/layering-dto)）。入参必须独立定义 `Request` DTO 并附带 [Bean Validation 参数校验](/notes/java-backend/bean-validation) 注解，进入 Service 前转为领域 `Command`；出参必须独立定义 `VO`，既隐藏 `deleted`、`version`、密码哈希等内部敏感字段，又能在未来改表结构时不破坏对外接口契约。

响应体统一采用 `ApiResult<T>(String code, String message, T data, String traceId)`，成功与失败都返回 `traceId` 方便排查，同时给文件下载、SSE 和第三方回调保留不包装的原生出口。错误码坚持语义化、模块前缀化（如 `COMMON_001`、`USER_001`、`ORDER_002`）且发布后绝不随意改名；内部管理系统可以统一 HTTP `200` 由业务 `code` 区分失败，对外开放 API 则应同时精准表达 HTTP 状态码（`201` 创建成功、`400` 参数错、`401` 未登录、`403` 无权限、`404` 不存在、`409` 状态/幂等冲突、`500` 服务端未知错误）。完整的异常与日志分级规范见 [统一异常与错误码](/notes/java-backend/exception-error-code)。

## 统一分页、筛选与防注入排序白名单

列表接口最容易出现各模块各写各的乱象，务必全项目统一一套分页契约：请求侧固定 `pageNo`（从 1 开始）、`pageSize`（默认 20，服务端硬限制上限如 100 或 200，防止恶意传 `pageSize=999999` 打爆内存）和 `sort`；响应侧固定返回 `PageResult<T>(List<T> records, long total, long pageNo, long pageSize, long pages)`。

筛选参数要区分精确匹配（`status=PAID`）、时间范围（`startTime` / `endTime`）、关键字模糊搜索（明确标注匹配哪几列）以及多选集合。尤其要警惕**动态排序字段的 SQL 注入风险**——绝不允许把前端传来的 `sort` 字符串直接 `${}` 拼进 `ORDER BY`！必须通过代码白名单映射或 XML 枚举分支严格限定允许排序的列：

```java
private static final Map<String, SFunction<OrderEntity, ?>> SORT_FIELDS = Map.of(
    "createTime", OrderEntity::getCreateTime,
    "amount", OrderEntity::getAmount
);
```

在 MyBatis XML 中同理，一律使用 `<choose><when test="query.sort == 'amount_desc'">order by o.amount desc</when><otherwise>order by o.create_time desc</otherwise></choose>`，彻底杜绝非法列名注入。

## 幂等、权限边界与版本兼容演进

对于下单、支付、发券、创建唯一资源以及第三方回调这类高危写接口，必须在设计阶段就把幂等策略写清楚。客户端通过请求头携带 `Idempotency-Key: pay-order-10001-v1`，服务端维护包含 `key`、`status`（`PROCESSING` / `SUCCESS` / `FAILED`）、成功响应摘要和过期时间的幂等记录：
- 首次请求：原子占位并执行业务，成功后回写结果摘要。
- 并发重试（仍在 `PROCESSING`）：返回“处理中”或 HTTP `409`。
- 重复请求（已 `SUCCESS`）：直接返回第一次缓存的成功结果，不重复扣款或建单。
- 相同 Key 但请求参数哈希不同：直接拒绝并报幂等冲突。

权限校验同样不能停留在前端隐藏按钮。接口文档必须明确**是否需要登录、所需角色/权限标识以及数据归属范围**（例如“仅能取消本人或本租户下的订单”），并在 Service 层硬校验数据权限（防越权水平攻击）：

```java
OrderEntity order = orderRepository.getRequired(orderId);
if (!permissionService.canCancel(currentUser, order)) {
    throw new BizException(ErrorCode.COMMON_FORBIDDEN);
}
```

接口一旦上线，就要严格遵守向后兼容纪律：对外开放 API 建议从第一天起显式带路径版本号（`/api/v1/users`）。**新增非必填响应字段或可选入参**通常向后兼容；而**删除字段、改变字段类型或业务含义、修改已有错误码、改动分页结构**都属于破坏性变更，必须升版本并行过渡。

在动手写 Controller 之前，试着用极简契约把接口的**方法、路径、登录与权限、幂等依据、请求体字段表、成功响应示例、以及覆盖到的全部错误码（参数错、未登录/无权限、资源不存在、状态不合法、幂等冲突）**写清楚。只要这份一页纸的契约能严丝合缝写出来，后面的代码和联调几乎不会走偏。

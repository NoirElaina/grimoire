---
title: 工具调用协议
sidebarTitle: 工具调用协议
---

# 工具调用协议

刚开始接触大模型开发时，很容易产生一个错觉：模型“调用”了我的工具，所以是模型直接连上了我的数据库、读了我的本地文件或者发了 HTTP 请求。

事实完全相反。**模型从头到尾都不会执行任何外部代码**，它只做一件事：根据你传进去的工具描述，在输出流里吐出一段结构化的 JSON 请求，告诉宿主应用“我建议你帮我调一下这个函数，参数大概长这样”。真正去校验权限、连数据库、发请求、处理超时、把结果塞回对话历史的，全都是你自己的宿主运行时（Host Runtime）。

理解了这条硬边界，你就能明白为什么生产级 Agent 不能把工具调用当成简单的“塞几个函数给模型”，而必须把工具定义、参数校验、风险审批、结果回填、幂等控制和链路追踪全部协议化。

## Function Calling 的完整生命周期

把一次带工具调用的对话拆开来看，模型和宿主应用其实是打乒乓球的关系，整个闭环需要经过两次甚至多次模型请求才能产出一句最终回答：

<NoteFlow :steps="[
  { title: '1. 注入工具定义', desc: '宿主应用把用户问题和所有可用工具的 JSON Schema 拼进请求发给模型' },
  { title: '2. 模型输出 tool_call', desc: '模型判断单靠参数记忆答不上来，于是返回一个或多个结构化调用请求（含唯一 id）' },
  { title: '3. 宿主拦截与校验', desc: '应用层解析 tool_call，按序做工具存在性检查、JSON Schema 校验、RBAC 鉴权与高风险审批' },
  { title: '4. 真实执行与裁剪', desc: '在超时与重试策略下执行本地函数、HTTP API 或 MCP tools/call，对返回数据做脱敏与分页裁剪' },
  { title: '5. 回填 tool_result', desc: '将结果按原 toolCallId 包装成 tool_result 消息追加进对话历史，再次请求模型继续推理' }
]" />

为什么要多此一举地“二次请求模型”？因为大模型本身是无状态的纯文本/Token 预测器，工具执行完的结果不会自动凭空出现在模型的注意力窗口里。只有应用把 `tool_result` 作为一条新消息追加进 `messages` 数组重新发给模型，模型才能“看见”刚才查出来的订单状态，从而给出“订单 O10086 当前状态是已支付”的准确答复；如果忘了回填，模型就只能靠猜。

而且很多时候一轮还不够。模型查完订单可能发现还需要查退款政策、再算违约金，所以工程上几乎都是在一个带上限的 `for` 循环里反复推进：

```python
for step in range(max_tool_rounds):
    response = call_model(messages, tools)

    if not response.tool_calls:
        return response.final_text

    for tool_call in response.tool_calls:
        tool_result = handle_tool_call(tool_call)
        messages.append(tool_result)

raise RuntimeError("超过最大工具调用轮数")
```

这段主循环骨架虽短，却藏着几个关键设计：
- **`max_tool_rounds`**：硬性的轮数熔断器。如果没有它，一旦工具报错或模型陷入逻辑死胡同，它就会无限重复查询，把 Token 预算和下游接口一起打穿。
- **`response.tool_calls`**：一次模型响应里可能包含**多个并行调用**（比如同时查 `get_user`、`get_order` 和 `get_refund_policy`）。宿主运行时可以根据工具之间有没有参数依赖，决定是并发跑还是按依赖拓扑串行跑——如果工具 B 的入参依赖工具 A 的输出，就绝不能盲目并行。
- **终止条件**：除了模型主动输出 `final_text` 正常收尾外，触发最大轮数、工具不可恢复失败、用户手动取消、或者高风险审批被拒，都必须能干净地跳出循环。

## Tool Definition：模型选工具的唯一依据

模型并不知道你的代码内部怎么写，它决定“用不用工具、选哪个工具、参数怎么填”，依据全部来自你传给它的 **Tool Definition**：

```json
{
  "name": "search_docs",
  "description": "Search project documentation by keyword. Use for internal architecture and config lookup; do not use for live web news.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "minLength": 1,
        "maxLength": 200
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 20,
        "default": 5
      }
    },
    "required": ["query"],
    "additionalProperties": false
  },
  "riskLevel": "low",
  "timeoutMs": 3000
}
```

逐个拆开看这些字段在协议里的作用：
- **`name` 与 `description`**：这是模型路由的核心特征。千万不要随手写一句 `Useful tool.`，那等同于蒙住模型的眼睛让它盲选。一份合格的 `description` 必须讲清五件事：工具做什么、什么时候该用（以及什么时候不该用）、输入字段含义、返回什么、有哪些明确限制。
- **`inputSchema`**：基于 JSON Schema 规范声明入参结构。`minLength`/`maxLength`、`minimum`/`maximum` 限定了取值边界，`required` 标明必填项。特别要注意 **`additionalProperties: false`**——明确关闭额外属性，能防止模型自己脑补出不存在的字段名（比如把 `limit` 写成 `topK`），同时也是开启严格结构化输出（Structured Outputs）的前置要求。
- **`riskLevel` 与 `timeoutMs`**：这两项是给宿主运行时看的元数据（发送给模型 API 时通常会被剥离），用来驱动后续的权限拦截、人工审批与超时熔断。

::: tip Structured Outputs 为什么不能替代应用层校验？
开启严格模式（Strict Schema）后，推理引擎底层会通过**受限解码（Constrained Decoding）**机制——在每一步采样 Token 之前，利用状态机或 CFG 语法掩码把不符合 JSON Schema 的 Token 概率直接置零——从而在语法层面保证模型吐出的 JSON 严丝合缝。

但这绝对不等于应用层可以跳过校验：JSON Schema 只能约束“数据长什么样”，它不懂业务权限（当前用户能不能查别人的订单）、不懂风险审批（删除和支付要不要弹窗确认），更不会替你处理超时和重试。工程上永远是三层纵深防御：**Strict Schema 是第一层，应用层参数与权限校验是第二层，人工审批是高风险动作的第三层。**
:::

## Tool Call 与分发器：永远不要轻信模型参数

模型决定调用工具时，吐出来的请求大致长这样：

```json
{
  "type": "tool_call",
  "id": "call_01HZX",
  "name": "search_docs",
  "arguments": {
    "query": "MCP Streamable HTTP",
    "limit": 5
  }
}
```

这里最容易被忽略的是 **`id`**（回填时对应 `toolCallId`）。运行时必须严格用这个全局唯一 ID 把请求和结果一一绑定，绝不能靠工具名去凑合——因为同一轮推理里，模型完全可能并行发起三次同名工具调用（比如同时用三个不同关键词调 `search_docs`），没有 `id` 就根本对不上号。

拿到 `tool_call` 后，宿主应用通过统一的分发器（Dispatcher）做全链路管控：

```python
def handle_tool_call(tool_call):
    name = tool_call["name"]
    arguments = tool_call["arguments"]

    tool = tool_registry.get(name)
    if tool is None:
        return tool_error(tool_call["id"], "UNKNOWN_TOOL", "工具不存在")

    validated_args = validate_json_schema(tool.input_schema, arguments)
    check_permission(tool, validated_args)
    check_risk_and_approval(tool, validated_args)

    try:
        result = tool.execute(validated_args)
        return tool_success(tool_call["id"], result)
    except Exception as error:
        return tool_error(tool_call["id"], "TOOL_EXECUTION_ERROR", str(error))
```

把分发器里的每一个环节拆解清楚：
- **`tool_registry.get(name)`**：白名单查表。模型有时会产生幻觉，凭空编造一个根本没注册过的工具名，查表直接拦截并返回 `UNKNOWN_TOOL`，让模型意识到该工具不可用。
- **`validate_json_schema`**：运行时强校验。一旦 `arguments` 违反了 `inputSchema`（例如 `limit` 传了 50 超过了上限 20），不要直接抛未捕获异常崩掉整个进程，而是把结构化错误回填给模型：
  ```json
  {
    "toolCallId": "call_01HZX",
    "ok": false,
    "error": {
      "code": "INVALID_ARGUMENTS",
      "message": "`limit` must be <= 20",
      "retryable": true
    }
  }
  ```
  这样模型在下一轮就能看到明确报错并自我修正参数；当然，应用层要对单次调用的“参数自纠次数”设上限，防止它反复填错空转。
- **`check_permission` 与 `check_risk_and_approval`**：硬性权限与风险网关，下面展开讲。

### Function Calling 与 MCP 的衔接

很多人会把 Function Calling 和 MCP（Model Context Protocol）混为一谈。其实它们处于不同层级：**Function Calling 是模型与宿主应用之间的调用机制，而 MCP 是宿主应用与外部工具服务之间的通信协议**。二者串联起来的链路非常清晰：

<NoteFlow :steps="[
  { title: '模型侧', desc: '模型输出标准 tool_call' },
  { title: 'Host 路由', desc: 'Host 查表发现该工具挂载在某个 MCP Server 上' },
  { title: 'MCP 传输', desc: 'Host 通过 JSON-RPC 发送 tools/call 给 MCP Server' },
  { title: 'Server 执行', desc: 'MCP Server 执行实际操作并返回原始结果' },
  { title: 'Host 治理与回填', desc: 'Host 对返回做长度裁剪、脱敏、错误结构化与可信度标记，包装成 tool_result 回填模型' }
]" />

切记不要把 MCP Server 返回的原始数据不经处理直接塞给模型——外部工具返回里可能藏着超大报文、敏感字段，甚至恶意的 Prompt Injection 文本，宿主层必须把好最后一关。

## 风险分级、权限控制与 Guardrail

权限控制绝对不能写在 System Prompt 里祈祷模型听话，必须由运行时代码强行把关。工程上通常先把所有工具按副作用划成五个风险等级：

| 风险等级 | 典型工具例子 | 运行时默认策略 |
| --- | --- | --- |
| `read` | 搜索文档、读取公开数据 | 权限通过后可直接执行 |
| `write` | 写本地文件、创建内部记录 | 严格检查 RBAC 权限与操作目录范围 |
| `external` | 发邮件、发 IM 消息、调第三方写接口 | 通常需要人工审批，限制收件人/目标白名单 |
| `destructive` | 删除文件、删库、发起付款 | 强制人工审批，展示影响面预览 |
| `privileged` | 修改系统配置、变更权限策略 | 默认禁用，仅允许管理员显式审批后开启 |

落到代码层，鉴权逻辑会结合用户权限集合与工具元数据一起决策：

```ts
async function authorize(user: User, tool: ToolDefinition, args: unknown) {
  if (!user.permissions.includes(tool.requiredPermission)) {
    return deny('PERMISSION_DENIED')
  }
  if (tool.approvalRequired) {
    return requestApproval(tool, args)
  }
  return allow()
}
```

如果命中了 `approvalRequired`，弹给人工审批的 payload 绝不能只有一句干巴巴的“是否同意 Agent 继续？”，而必须让人清楚看到**将要发生什么以及影响范围有多大**：

```json
{
  "tool": "delete_file",
  "arguments": {
    "path": "docs/notes/agents/old.md"
  },
  "risk": "destructive",
  "reason": "Delete obsolete note after replacement",
  "dryRun": {
    "filesAffected": 1
  }
}
```

除了权限和审批，工具执行前后都应该套上 **Tool Guardrail（护栏）**：
- **执行前护栏**：检查参数是否越权、文件路径有没有通过 `../` 逃逸出允许的工作目录、邮件收件人是否在白名单内。如果是 SQL 查询工具，还要在 AST 解析层卡死规则——只允许 `SELECT`、禁止访问 `information_schema`、强制带 `LIMIT`、禁止 `SELECT *`、单条查询最长执行 3 秒。
- **执行后护栏**：扫描返回体里是否包含手机号、Token、密钥等敏感信息并自动脱敏，检查字节长度是否超标，以及确认外部写操作是否真的落盘成功。

## 工具结果协议、裁剪与分页

无论是成功还是失败，回填给模型的 `tool_result` 都应该遵循统一的外壳协议，让模型和观测系统都能稳定解析：

```json
{
  "toolCallId": "call_01HZX",
  "ok": true,
  "data": {
    "items": [
      {
        "title": "MCP Transports",
        "url": "https://modelcontextprotocol.io/docs/concepts/transports"
      }
    ],
    "nextCursor": "cursor_abc",
    "truncated": true
  },
  "metadata": {
    "latencyMs": 83,
    "source": "docs-index"
  }
}
```

发生超时或业务异常时，返回对称的错误外壳（注意隐藏内部堆栈和数据库连接串等敏感信息）：

```json
{
  "toolCallId": "call_01HZX",
  "ok": false,
  "error": {
    "code": "TIMEOUT",
    "message": "search_docs timed out after 3000ms",
    "retryable": true
  }
}
```

工具返回体绝对不能无限制膨胀。曾经最常见的线上事故，就是模型调了一个日志查询工具，工具直接把几兆字节的原始日志全塞回上下文，瞬间撑爆 Token 窗口还把系统提示词挤得注意力涣散。工程上的裁剪手段通常组合使用：工具内部默认分页、对返回对象做字段白名单过滤、超长正文先做摘要、二进制文件或大附件只返回引用 ID，超出预算时在返回里显式标注 `truncated: true` 并附带 `nextCursor`，让模型需要时自己翻下一页。

## 幂等性、超时重试与全链路 Trace

只要工具带有外部副作用（下单、扣款、发邮件），就必须直面分布式系统里最经典的难题：**请求发出去了，但网络超时没收到回包，运行时要不要重试？**

答案是：只有做好了**幂等**的写操作才允许重试。做法是在工具入参里强制携带由运行时生成的幂等键（通常由 `runId` 和 `toolCallId` 拼接，如 `run_123:call_456`），并在服务端数据库建立唯一索引兜底：

```sql
create unique index uk_agent_tool_idempotency
on agent_tool_execution (idempotency_key);
```

底层机制很直接：当第一次请求实际已落库、只是回包丢了触发超时重试时，第二次携带相同 `idempotency_key` 的请求会撞上数据库的唯一索引约束。服务端捕获冲突后，直接查出第一次的执行结果原样返回，不会重复扣款或连发两封邮件。

配合幂等机制，每个工具都需要声明明确的超时与重试策略（如 `timeoutMs: 5000`、`maxAttempts: 2`、`backoffMs: 300`）。重试只适用于网络抖动下的**只读操作**或**已实现幂等的写操作**；对于未做幂等的支付、发信、不可逆删除以及人工审批动作，一律禁止自动重试。

最后，每一次工具调用都必须全量进入观测 Trace：

```json
{
  "runId": "run_123",
  "toolCallId": "call_456",
  "toolName": "search_docs",
  "argumentsHash": "sha256:...",
  "approvedBy": null,
  "startedAt": "2026-06-07T12:00:00Z",
  "latencyMs": 83,
  "ok": true,
  "errorCode": null
}
```

这里有个细节值得留意：日志里记录的是 `argumentsHash` 或脱敏后的摘要，而不是直接把原始参数明文落盘，这样既能通过 `runId` + `toolCallId` 完整复盘“哪一轮调了什么、谁审批的、耗时多久、为什么报错”，又能避免把用户隐私或凭据泄漏进日志系统。

---
title: Agent 主循环
sidebarTitle: Agent 主循环
---

# Agent 主循环

不管外面的 Agent 框架包装得多复杂，剥到最底层，单个 Agent 的心脏永远是一段非常朴素的 `while` 循环：**组装上下文 -> 调模型 -> 判断模型是要直接回答还是调用工具 -> 校验权限并执行工具 -> 把工具结果塞回上下文 -> 进入下一轮，直到触发终止条件**。

把这圈主循环的数据结构、预算守卫、工具授权、错误处理和 Trace 写稳，你对所有 Agent 运行时的底层运作就全看透了。

## 主循环的三个核心数据结构

在动手写循环之前，先把状态、消息和预算三个类型定清楚——它们不是为了炫技，而是防止 Agent 无限循环、账单失控、或者乱调高危工具的救命绳：

```ts
type AgentRunState = {
  runId: string
  userId: string
  task: string
  messages: AgentMessage[]
  tools: ToolDefinition[]
  budget: RunBudget
  status: 'running' | 'waiting_approval' | 'completed' | 'failed'
  trace: AgentTrace
}

type AgentMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: ToolResult }

type RunBudget = {
  maxTurns: number
  remainingTurns: number
  maxToolCalls: number
  remainingToolCalls: number
  maxInputTokens: number
  maxOutputTokens: number
  deadlineMs: number
}
```

拆解这三个核心类型里每个字段的职责：

- **`AgentRunState`**：一次完整 Agent 执行的运行态快照。`runId` 用于全链路日志与 Trace 追踪；`userId` 透传给工具层做数据权限鉴权（防止越权查别人数据）；`messages` 保存本轮会话的完整消息序列；`tools` 是当前允许暴露给模型的工具契约列表；`status` 用有限状态机显式区分正在运行（`running`）、挂起等人工审批（`waiting_approval`）、正常完成（`completed`）和异常终止（`failed`）；`trace` 记录每一步可回放的审计事件。
- **`AgentMessage`**：严格对齐主流 LLM Chat/Responses API 的四种角色消息。尤其注意 **`assistant` 消息里的 `toolCalls`** 与 **`tool` 消息里的 `toolCallId`** 必须一一对应——模型在一轮里可能并行发出多个工具调用，底层协议全靠 `toolCallId`（如 `call_001`）把每个执行结果准确归位给对应的调用请求。
- **`RunBudget`**：硬性资源天花板。同时从**最大推理轮数（`maxTurns`）**、**最大工具调用次数（`maxToolCalls`）**、**单次/累计 Token 预算（`maxInputTokens` / `maxOutputTokens`）** 和 **绝对截止时间戳（`deadlineMs`）** 四个维度兜底，任何一个耗尽立刻熔断。

## 主循环执行骨架与核心流转

```ts
async function runAgent(input: UserInput): Promise<AgentResult> {
  const state = initRunState(input)

  while (state.status === 'running') {
    assertBudget(state.budget)

    const modelInput = buildModelInput(state)
    const modelOutput = await callModel(modelInput)

    appendAssistantMessage(state, modelOutput)
    recordGenerationTrace(state.trace, modelInput, modelOutput)

    if (modelOutput.finalAnswer) {
      state.status = 'completed'
      return buildFinalResult(state, modelOutput.finalAnswer)
    }

    for (const toolCall of modelOutput.toolCalls) {
      const decision = await authorizeToolCall(state, toolCall)
      if (decision.type === 'needs_approval') {
        state.status = 'waiting_approval'
        return buildApprovalResult(state, toolCall)
      }

      const toolResult = await executeToolCall(state, toolCall)
      appendToolResult(state, toolCall.id, toolResult)
      recordToolTrace(state.trace, toolCall, toolResult)
    }
  }

  throw new Error(`agent stopped with status: ${state.status}`)
}
```

顺着 `runAgent` 的每一行看清它的工程设计：

1. **`assertBudget(state.budget)`**：每轮循环开头第一件事先查预算，而不是等跑完再算账。
2. **`buildModelInput(state)`**：把 `AgentRunState` 按上下文窗口预算组装成发给 LLM 的请求体（后文详述拼接顺序）。
3. **`callModel` 与 `recordGenerationTrace`**：调用模型拿到结构化响应后，先将 `assistant` 消息追加进历史并写入 Trace，确保即使后续工具执行崩了，也能复盘模型到底想干什么。
4. **分流判断**：模型输出有三种形态——**普通文本**（`finalAnswer`，满足任务则置 `completed` 结束）、**结构化工具调用**（`toolCalls`，进入工具执行分支）、**结构化业务结果**（按预设 JSON Schema 校验，不通过则触发有限次纠错重试）。
5. **授权门禁 `authorizeToolCall`**：绝不盲信模型参数直接执行。若工具属于高风险操作，直接把状态切为 `waiting_approval` 并返回审批单挂起当前运行，等人工批准后再从断点恢复。
6. **执行与回填**：`executeToolCall` 执行完后，通过 `appendToolResult` 构造 `role: 'tool'` 消息写回 `state.messages` 并记录 `recordToolTrace`，随后循环自动进入下一轮。

## 结构化工具调用、授权校验与结果回填

千万不要让模型在自然语言里输出一句 `我准备调用 search_docs("MCP Streamable HTTP")` 然后靠正则表达式去硬抠——模型稍微换个标点或换行，解析器立刻崩溃。工具调用必须走模型原生的结构化 Tool Calling 协议：

```json
// 模型返回的 toolCalls
{
  "toolCalls": [
    {
      "id": "call_001",
      "name": "search_docs",
      "arguments": {
        "query": "Spring transaction propagation"
      }
    }
  ]
}
```

拿到 `ToolCall` 后，在真正执行前必须过七道安检：**工具名是否存在于白名单、入参是否通过 JSON Schema 校验、当前 `userId` 是否有权限、工具是否有外部副作用、是否需要人工审批、是否触发频控限流、是否命中敏感路径或危险参数**。

```ts
async function authorizeToolCall(state: AgentRunState, call: ToolCall) {
  const tool = findTool(call.name)
  validateJsonSchema(tool.inputSchema, call.arguments)

  if (tool.riskLevel === 'high') {
    return {
      type: 'needs_approval',
      reason: 'high risk tool',
      toolCall: call
    }
  }

  return { type: 'approved' }
}
```

这里 `findTool` 确保模型无法幻觉调用未注册的内部函数，`validateJsonSchema` 在入参碰到真实数据库或文件系统前就拦下缺字段、错类型的数据，`tool.riskLevel === 'high'` 则把写库、删文件、发邮件、扣款等动作统一导流到人工审批。

工具执行完后，结果不是直接吐给用户，而是打包成带 `toolCallId` 的 `tool` 消息回填到上下文里：

```json
{
  "role": "tool",
  "toolCallId": "call_001",
  "content": {
    "ok": true,
    "data": [
      {
        "title": "Transaction Propagation",
        "url": "https://docs.spring.io/..."
      }
    ]
  }
}
```

模型在下一轮看到这条结果后，自主决定是继续调下一个工具、直接汇总最终答案、向用户追问补充信息，还是触发人工审批。

## 上下文装配顺序、终止条件与错误自修复

### 每一轮的上下文装配顺序

`buildModelInput` 不是无脑把所有历史消息 `concat` 起来，而是按稳定性和优先级分层拼接：

<NoteFlow :steps="[
  { title: '1. 静态前缀（高 KV Cache 命中）', desc: 'system instructions + developer/runtime rules + available tools。保持前缀跨轮次稳定，能大幅复用大模型推理层的 Prompt/KV Cache，显著降低首字延迟与费用。' },
  { title: '2. 任务与压缩状态', desc: 'task brief（当前任务简报）+ compressed prior state（早期对话的摘要压缩态）。' },
  { title: '3. 近期历史与检索证据', desc: 'short-term history（最近几轮完整交互）+ retrieved context（RAG 召回片段）。' },
  { title: '4. 最新消息', desc: 'latest user/tool messages（当前用户输入与最新回填的工具结果）。' }
]" />

超窗口预算时，**绝不能粗暴从数组开头截断**——否则会把系统规则、任务目标和 `assistant(toolCalls)` 与 `tool(toolCallId)` 的配对因果关系直接砍断（很多模型 API 遇到孤立的 `tool` 消息会直接报 400）。正确做法是按预算裁剪冗长的工具返回值、把早期多轮对话摘要压缩、剔除低价值日志，始终保住顶部系统约束和最近几轮完整的调用配对。

### 七类必须明确的终止条件

没有终止条件的 Agent 在线上迟早会陷入无限循环。主循环必须显式处理七种出口：`finalAnswer`（正常产出答案）、`maxTurns`（轮数耗尽）、`maxToolCalls`（工具调用超限）、`deadlineMs`（整体超时）、`waiting_approval`（等待人工审批挂起）、`fatal_tool_error`（不可重试的致命工具故障）、`guardrail_blocked`（命中安全护栏拦截）。

### 错误处理：把可修复错误喂回给模型

| 错误场景 | 工程处理策略 |
| --- | --- |
| 模型调用超时 / 限流 | 指数退避重试 1~2 次，仍失败则降级备用模型或优雅报错 |
| 工具入参不合法（Schema 校验失败） | **不要直接炸掉整个 Run**，把结构化错误回填给模型让它自行修正重调 |
| 工具名不存在 | 判定为配置错误或严重幻觉，记录告警并终止 |
| 工具下游返回 5xx | 按工具自身的幂等性与重试策略决定是否重试 |
| 工具权限不足 | 明确返回拒绝原因，让模型换方案或告知用户 |
| 结构化输出不合 Schema | 回填校验错误信息，限制最多修正 2~3 次 |
| 预算耗尽 | 停止循环，汇总已有进展并如实返回部分结果与终止原因 |

把参数错误包装成结构化 JSON 回填给模型，往往下一轮模型自己就能把漏掉的 `query` 补上并调用成功：

```json
{
  "ok": false,
  "error": {
    "code": "INVALID_ARGUMENTS",
    "message": "field `query` is required",
    "retryable": true
  }
}
```

### 全链路 Trace 与何时升级为工作流

一次运行至少要把 `run started`、每轮模型输入输出摘要、`tool call requested`、`approved / rejected`、`tool execution result`、`guardrail result`、`final answer` 和 `run completed / failed` 串进 Trace——出了线上事故，靠它才能精准定位“哪一轮开始跑偏、参数从哪来的、Token 和耗时到底花在哪个工具上”。

最后守住一条架构克制原则：**简单问答与单步/几步动态探索，把单 Agent 主循环写稳就完全够用**；只有当业务出现大量固定顺序步骤、跨天人工审批挂起、崩溃后持久化断点续跑、多角色并行协作或严格状态机流转时，才需要引入 LangGraph 这类工作流图框架。

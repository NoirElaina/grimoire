---
title: 工具调用
sidebarTitle: 工具调用
---

# 工具调用

很多团队刚开始给 Agent 接工具时，习惯直接在调模型 SDK 的代码里写一堆 `if (toolName === 'read_file') { ... }`。工具一多，参数校验、权限拦截、工作区防穿越、日志脱敏和人工确认全揉成一团，改一处炸一片。

真正可维护的做法，是把工具层做成独立于大模型的**可控执行平面（Execution Plane）**，Agent 主循环只是它的一个调用方。一条请求从模型吐出到结果回填，严格穿过七道关卡：

<NoteFlow :steps="[
  { title: 'Tool Registry', desc: '按工具名查表定位定义，拦截模型编造的未注册工具' },
  { title: 'Schema Parse', desc: '用 Zod 等运行时校验器核验参数类型与结构' },
  { title: 'Tool Gate', desc: '结合风险等级与当前运行模式，裁决 allow / deny / confirm' },
  { title: 'Tool Execute', desc: '在路径与网络边界约束下执行真实逻辑' },
  { title: 'Result Normalize & Event', desc: '将成功或异常归一为受控摘要结构，同时发出 ToolEvent 供 UI 时间线与审计消费' }
]" />

## 风险分层与核心类型契约

动手写代码前，先把工具按副作用拆成三个风险等级——`read`（读文件、搜代码，默认放行但仍限范围）、`write`（写文件、改配置，受工作区边界与运行模式管控）和 `external`（发消息、部署、调外部生产接口，默认需要确认与鉴权）。

基于这套分层，我们用 TypeScript + Zod 勾勒出整个工具平面的核心契约：

```ts
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z, type ZodTypeAny } from 'zod'

export type ToolRisk = 'read' | 'write' | 'external'
export type ToolMode = 'read-only' | 'safe-write' | 'full-access'

export type ToolContext = {
  workspaceRoot: string
  sessionId: string
  userId?: string
  mode: ToolMode
  allowNetwork: boolean
}

export type ToolDefinition<TSchema extends ZodTypeAny, TResult> = {
  name: string
  description: string
  risk: ToolRisk
  inputSchema: TSchema
  execute: (args: z.infer<TSchema>, context: ToolContext) => Promise<TResult>
}
```

把这里几个类型的职责讲透：
- **`ToolContext`**：由宿主运行时注入的执行上下文（绝对不由模型传入）。它携带了物理隔离根目录 `workspaceRoot`、会话追踪 `sessionId`、用户身份 `userId`、当前权限模式 `mode`（只读、安全写、全权限）以及网络开关 `allowNetwork`。
- **`ToolDefinition<TSchema, TResult>`**：利用泛型把 Zod 校验规则 `inputSchema` 和 `execute` 的强类型入参 `z.infer<TSchema>` 绑定在一起——编译期和运行期完全对齐。同时记住：**`inputSchema` 是暴露给模型的参数合同，而 `execute` 永远只留在 Host 内部**。

## 路径安全边界与读写工具实现

文件类工具最容易出目录穿越事故（比如模型传一个 `../../etc/passwd` 或 `../.env`）。记住：**Zod 校验通过 `{ path: string }` 只能证明参数是个字符串，绝不代表这个路径安全**。必须在 Host 侧写死物理路径校验：

```ts
export function resolveWorkspacePath(workspaceRoot: string, inputPath: string) {
  const root = path.resolve(workspaceRoot)
  const fullPath = path.resolve(root, inputPath)
  const relative = path.relative(root, fullPath)

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path is outside workspace: ${inputPath}`)
  }

  return fullPath
}
```

`resolveWorkspacePath` 先把 `workspaceRoot` 和目标路径都归一化为绝对路径，再算 `path.relative(root, fullPath)`——只要相对路径以 `..` 开头，或者跨盘符变成了绝对路径，就说明已经逃逸出了工作区，直接抛错拦死。

有了这把锁，再分别实现只读工具 `read_file` 和写入工具 `write_file`：

```ts
const readFileInput = z.object({ path: z.string().min(1) })

export const readFileTool: ToolDefinition<
  typeof readFileInput,
  { path: string; content: string }
> = {
  name: 'read_file',
  description: 'Read a UTF-8 text file from the current workspace.',
  risk: 'read',
  inputSchema: readFileInput,
  async execute(args, context) {
    const fullPath = resolveWorkspacePath(context.workspaceRoot, args.path)
    const content = await fs.readFile(fullPath, 'utf-8')
    return { path: args.path, content }
  }
}

const writeFileInput = z.object({
  path: z.string().min(1),
  content: z.string()
})

export const writeFileTool: ToolDefinition<
  typeof writeFileInput,
  { path: string; bytes: number }
> = {
  name: 'write_file',
  description: 'Write a UTF-8 text file inside the current workspace.',
  risk: 'write',
  inputSchema: writeFileInput,
  async execute(args, context) {
    if (context.mode === 'read-only') {
      throw new Error('write is not allowed in read-only mode')
    }
    const fullPath = resolveWorkspacePath(context.workspaceRoot, args.path)
    await fs.writeFile(fullPath, args.content, 'utf-8')
    return { path: args.path, bytes: Buffer.byteLength(args.content, 'utf-8') }
  }
}
```

注意到 `writeFileTool.execute` 内部即便经过了外层 Gate，依然做了一次 `context.mode === 'read-only'` 的纵深兜底，并且只返回 `{ path, bytes }` 而不是把刚写完的整份大文件内容又塞回上下文。

## Tool Registry、模型投影与 Tool Gate

所有工具统一收拢到 **`ToolRegistry`** 里管理，彻底消灭主循环里的 `if/else` 分发。`register` 防止同名覆盖，`get` 拦截未知工具，`pick(names)` 让不同 Agent 可以共享同一个工具库、却只暴露各自被授权的子集：

```ts
export type AnyToolDefinition = ToolDefinition<ZodTypeAny, unknown>

export class ToolRegistry {
  private readonly tools = new Map<string, AnyToolDefinition>()

  register(tool: AnyToolDefinition) {
    if (this.tools.has(tool.name)) {
      throw new Error(`duplicate tool: ${tool.name}`)
    }
    this.tools.set(tool.name, tool)
  }

  get(name: string) {
    const tool = this.tools.get(name)
    if (!tool) throw new Error(`unknown tool: ${name}`)
    return tool
  }

  list() {
    return [...this.tools.values()]
  }

  pick(names: string[]) {
    return names.map((name) => this.get(name))
  }
}

export function toModelTool(tool: AnyToolDefinition) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema
  }
}
```

其中 `toModelTool` 是 Host 与大模型之间的**投影边界**：它只剥离出 `name`、`description` 和 `inputSchema` 发给模型 API，把 `risk`、`execute` 等宿主内部实现彻底隐藏起来。

紧接着是 **`Tool Gate`（权限闸门）**，它只回答一个纯粹的问题——“在当前 `ToolContext` 下，这个工具是直接放行（`allow`）、直接拒绝（`deny`），还是暂停等人确认（`confirm`）？”：

```ts
export type ToolDecision =
  | { action: 'allow' }
  | { action: 'deny'; reason: string }
  | { action: 'confirm'; reason: string }

export function checkToolPermission(
  tool: AnyToolDefinition,
  context: ToolContext
): ToolDecision {
  if (tool.risk === 'read') return { action: 'allow' }

  if (tool.risk === 'write') {
    if (context.mode === 'read-only') {
      return { action: 'deny', reason: 'current mode is read-only' }
    }
    if (context.mode === 'safe-write') {
      return { action: 'confirm', reason: 'write tool requires confirmation' }
    }
    return { action: 'allow' }
  }

  if (tool.risk === 'external') {
    if (!context.allowNetwork) {
      return { action: 'deny', reason: 'network access is disabled' }
    }
    return { action: 'confirm', reason: 'external side effect requires confirmation' }
  }

  return { action: 'deny', reason: 'unknown tool risk' }
}
```

这种基于联合类型（Discriminated Union）的 `ToolDecision` 设计，配合兜底的 `deny`，保证任何新增的风险枚举在漏配策略时默认安全拒绝（Fail-Closed）。

## 统一结果归一、事件流与 ToolDispatcher

如果 Dispatcher 写得太薄（只是包了一层 `tool.execute(args)`），异常处理、裁剪和日志就会散落到各处。生产级的 **`ToolDispatcher`** 会把结果归一（`NormalizedToolResult`）、事件广播（`ToolEvent`）和全流程拦截收口到一个类里：

```ts
export type ToolErrorType =
  | 'invalid_args'
  | 'permission_denied'
  | 'needs_confirmation'
  | 'execution_failed'

export type NormalizedToolResult =
  | { ok: true; summary: string; data?: unknown }
  | { ok: false; errorType: ToolErrorType; summary: string; data?: unknown }

export type ToolEvent =
  | { type: 'tool_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_success'; toolCallId: string; toolName: string; summary: string }
  | { type: 'tool_error'; toolCallId: string; toolName: string; errorType: ToolErrorType; summary: string }

export type ToolEventSink = (event: ToolEvent) => void

function summarizeResult(result: unknown) {
  const raw = typeof result === 'string' ? result : JSON.stringify(result)
  return raw.slice(0, 1000)
}
```

`summarizeResult` 卡死了回填摘要的长度上限，避免几万行日志直接炸穿上下文；`ToolEvent` 则是后续对接前端 SSE 时间线和审计日志的标准事件源。接着看 **`ToolDispatcher.dispatch`** 如何把七步串联起来：

```ts
export type ToolDispatchInput = {
  toolCallId: string
  toolName: string
  args: unknown
  context: ToolContext
}

export class ToolDispatcher {
  constructor(
    private readonly registry: ToolRegistry,
    private readonly emit?: ToolEventSink
  ) {}

  async dispatch(input: ToolDispatchInput): Promise<NormalizedToolResult> {
    let tool: AnyToolDefinition
    try {
      tool = this.registry.get(input.toolName)
    } catch (error) {
      return {
        ok: false,
        errorType: 'execution_failed',
        summary: error instanceof Error ? error.message : String(error)
      }
    }

    const parsed = tool.inputSchema.safeParse(input.args)
    if (!parsed.success) {
      return { ok: false, errorType: 'invalid_args', summary: parsed.error.message }
    }

    const decision = checkToolPermission(tool, input.context)
    if (decision.action === 'deny') {
      return { ok: false, errorType: 'permission_denied', summary: decision.reason }
    }
    if (decision.action === 'confirm') {
      return {
        ok: false,
        errorType: 'needs_confirmation',
        summary: decision.reason,
        data: { toolName: input.toolName, args: parsed.data }
      }
    }

    this.emit?.({
      type: 'tool_start',
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      args: parsed.data
    })

    try {
      const result = await tool.execute(parsed.data, input.context)
      const summary = summarizeResult(result)
      this.emit?.({
        type: 'tool_success',
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        summary
      })
      return { ok: true, summary, data: result }
    } catch (error) {
      const summary = error instanceof Error ? error.message : String(error)
      this.emit?.({
        type: 'tool_error',
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        errorType: 'execution_failed',
        summary
      })
      return { ok: false, errorType: 'execution_failed', summary }
    }
  }
}
```

注意 `safeParse` 而不是 `parse`：参数不合法时它不会抛出异常中断主循环，而是干净地返回 `errorType: 'invalid_args'`，方便模型下一轮自我修正。

## 接入 Agent Loop 与确认中断

有了厚实的 `ToolDispatcher`，Agent 主循环（`runToolAwareAgent`）就变得极其干净——它完全不用关心参数怎么校验、权限怎么判、异常怎么抓，只管在 `turn` 上限内推动对话、遇到 `needs_confirmation` 时立即把控制权交还给宿主：

```ts
export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string }
  | { role: 'tool'; toolCallId: string; content: string }

export type ModelResponse =
  | { type: 'final'; text: string }
  | { type: 'tool_call'; toolCallId: string; toolName: string; args: unknown }

export type ModelGateway = {
  generate: (input: {
    messages: ChatMessage[]
    tools: Array<ReturnType<typeof toModelTool>>
  }) => Promise<ModelResponse>
}

export async function runToolAwareAgent(params: {
  model: ModelGateway
  dispatcher: ToolDispatcher
  tools: AnyToolDefinition[]
  context: ToolContext
  userInput: string
}) {
  const messages: ChatMessage[] = [{ role: 'user', content: params.userInput }]

  for (let turn = 0; turn < 8; turn += 1) {
    const response = await params.model.generate({
      messages,
      tools: params.tools.map(toModelTool)
    })

    if (response.type === 'final') {
      return { type: 'final' as const, text: response.text }
    }

    const toolResult = await params.dispatcher.dispatch({
      toolCallId: response.toolCallId,
      toolName: response.toolName,
      args: response.args,
      context: params.context
    })

    if (!toolResult.ok && toolResult.errorType === 'needs_confirmation') {
      return {
        type: 'needs_confirmation' as const,
        toolCallId: response.toolCallId,
        toolName: response.toolName,
        summary: toolResult.summary,
        args: response.args
      }
    }

    messages.push({ role: 'assistant', content: `Tool call: ${response.toolName}` })
    messages.push({
      role: 'tool',
      toolCallId: response.toolCallId,
      content: JSON.stringify(toolResult)
    })
  }

  throw new Error('tool loop exceeded max turns')
}
```

当 `runToolAwareAgent` 返回 `needs_confirmation` 时，宿主向用户展示待执行工具名、理由和参数；用户批准后，宿主再用放行后的上下文重放该工具或续跑循环。同时每次调度都应记录脱敏后的审计日志（至少包含 `sessionId`、`toolCallId`、`toolName`、`risk`、`decision`、`durationMs`、`ok`、`errorType` 和 `summary`，绝不默认明文落盘密钥或完整生产报文）。

在实际项目里从零搭建这套体系，按这个顺序最顺手：先定 `ToolDefinition / ToolContext / ToolRisk` -> 写 `ToolRegistry` -> 实现只读工具与 `resolveWorkspacePath()` -> 实现写工具 -> 补 `ToolGate` -> 写 `NormalizedToolResult` -> 封装 `ToolDispatcher` 并接上 `ToolEvent` -> 最后才把整套执行平面挂进 Agent Loop。

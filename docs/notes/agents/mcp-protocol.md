---
title: MCP 协议
sidebarTitle: MCP 协议
---

# MCP 协议

如果说前面那篇《MCP 实战》偏重快速上手，这一篇我们把视角沉到协议栈内部，从实现一个 MCP Host / Client 的角度，拆透它的四层架构、JSON-RPC 2.0 消息分流、生命周期握手，以及 `stdio`、`Streamable HTTP` 与旧版 `HTTP + SSE` 三种传输层在网络报文与部署上的本质差异。

从实现视角看，MCP 的完整调用栈清晰地分成四层：

<NoteFlow :steps="[
  { title: 'Host / Agent Runtime', desc: '真正的宿主应用（IDE、聊天软件、Agent 运行时），负责向模型投影工具、做权限拦截与结果回填' },
  { title: 'MCP Client Session', desc: 'Host 内部针对某一个 Server 维护的协议会话实例，负责请求 ID 关联、生命周期与通知路由' },
  { title: 'Transport 传输层', desc: '负责把 JSON-RPC 报文送达对端：本地用 stdio，远程用 Streamable HTTP（或兼容 legacy SSE）' },
  { title: 'MCP Server', desc: '外部能力提供方，按规范暴露 tools、resources、prompts 三大原语' }
]" />

一个 Host 进程内部可以同时持有多个 `MCP Client` 实例，分别连向 filesystem、git、database 等不同 Server。模型永远不会直连任何 MCP Server，一切连接、路由与安全控制都在 Host 层完成。

## JSON-RPC 2.0 消息层与 Pending Request 机制

MCP 协议载荷完全建立在 **JSON-RPC 2.0** 之上，所有往来报文只分三类：
- **Request（带 `id` 和 `method`）**：需要对方回复，例如 `initialize`、`tools/list`、`tools/call`。
- **Response（带原 `id` 以及 `result` 或 `error`）**：严格按 `id` 与之前的 Request 配对。
- **Notification（有 `method` 但无 `id`）**：单向通知，无需响应，例如 `notifications/initialized`、`notifications/tools/list_changed`。

写一个 MCP Client 时，最核心的内存数据结构是一张 **`pendingRequests` 映射表**，用来在异步双工流里把响应精准还原回对应的 Promise：

```ts
type JsonRpcId = string | number

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  method: string
  startedAt: number
}

const pendingRequests = new Map<JsonRpcId, PendingRequest>()

function handleIncomingMessage(message: any) {
  if ('id' in message && ('result' in message || 'error' in message)) {
    handleResponse(message)
    return
  }
  if ('id' in message && message.method) {
    handleServerRequest(message) // 如 Server 反向发起 sampling/elicitation 请求
    return
  }
  if (!('id' in message) && message.method) {
    handleNotification(message)
    return
  }
  throw new Error('invalid JSON-RPC message')
}
```

这套路由规则非常干净：**按 `id` 对齐响应，按 `method` 分发服务端反向请求和单向通知**。

## 协议生命周期与两类错误边界

一条 MCP 会话从建立到销毁严格遵循五个阶段：

1. **`initialize` 能力协商**：Client 发送自己支持的 `protocolVersion`（如 `2025-11-25`）、`capabilities`（例如是否支持 `roots`、`sampling`、`elicitation`）与 `clientInfo`；Server 回复最终协商一致的版本、自身 `capabilities`（如 `tools.listChanged`、`resources.subscribe`、`logging`）与可选 `instructions`。
2. **`notifications/initialized` 就绪确认**：Client 收到初始化响应后发送无 `id` 通知，宣告握手完成，此后才允许发起业务请求。
3. **能力发现与投影**：Host 调用 `tools/list`、`resources/list`、`prompts/list`。注意三类原语的控制方各不相同——**`tools` 由模型控制（model-controlled）**，Host 通过 `toModelTool()` 只把 `name/description/inputSchema` 投影给模型；**`resources` 由宿主应用控制（application-controlled）**；**`prompts` 由用户触发控制（user-controlled）**。如果 Server 声明了 `listChanged: true`，运行中发来 `notifications/tools/list_changed` 时，Host 必须立刻刷新工具缓存，防止模型拿到过期 Schema。
4. **正常执行与两类错误区分**：调用 `tools/call` 时，MCP 明确区分了两种失败：
   - **协议错误（JSON-RPC `error` 对象，如 `-32602 Invalid params`）**：未知 method、非法 JSON-RPC 结构等系统级错误，通常由 Host 处理，不直接原样塞给模型。
   - **工具执行错误（JSON-RPC `result` 中设 `isError: true`）**：例如业务参数缺失 `"location is required"` 或下游接口查无此人，应当回填给模型，让模型有机会自我修正。
5. **优雅关闭**：`stdio` 模式关闭子进程 `stdin` 等待退出（超时则 kill），HTTP 有状态模式可发 `DELETE /mcp` 显式销毁 Session。

## 三种传输层深度剖析：`stdio` vs `Streamable HTTP` vs 旧版 `HTTP + SSE`

很多资料会把 MCP 的 `SSE` 和 `Streamable HTTP` 混为一谈，其实它们是两代完全不同的远程传输设计。

### 1. `stdio`（本地子进程标准传输）

Host 通过 `child_process.spawn` 拉起本地 Server 子进程，用三条管道分工：`stdin` 写请求、`stdout` 读响应、`stderr` 写日志。每条 JSON-RPC 消息独占一行（`\n` 作为 Framing 分隔符），因此 **Server 端绝对不能用 `console.log` 往 `stdout` 打任何调试信息**（必须用 `console.error` 写 `stderr`），消息内部也不能夹带未转义的原始换行。Host 还要监听子进程 `exit` 事件，一旦 Server 意外崩溃，立即 reject 掉 `pendingRequests` 里所有悬空请求。它的优势是免端口、免 HTTP 鉴权、生命周期紧跟 Host；缺点是无法跨机器或多客户端共享。

### 2. `Streamable HTTP`（现代远程标准传输）

远程 MCP Server 的当前主线。它只暴露**一个统一端点**（如 `https://example.com/mcp`），同时承接 `POST`、`GET` 和 `DELETE`：

- **`POST /mcp` 发送消息**：Client 必须携带 `Accept: application/json, text/event-stream`、协商后的 `MCP-Protocol-Version`，以及（若有）`MCP-Session-Id`。对于短耗时请求，Server 直接返回 `200 OK` + `Content-Type: application/json`；对于长耗时工具或中途需要发进度通知（`notifications/progress`）的请求，Server 直接在**同一条 POST 响应里**升级为 `Content-Type: text/event-stream` 推送多条 SSE 帧，最后一帧携带对应 `id` 的最终 `result`（注意 SSE 帧的 `data` 仍然是完整 JSON-RPC 报文，不要把 `event: message` 当成业务类型）。
- **`GET /mcp` 主动推送通道**：Client 可按需开启一条额外的服务端到客户端 SSE 流，专门接收异步通知或服务端反向请求。注意**常规 POST 请求的响应应走该 POST 自身的 HTTP 响应，不要随便塞进 GET SSE 流里**（断线恢复场景除外）。
- **Session 管理与水平扩展**：Server 可在 `initialize` 响应头下发 `MCP-Session-Id`。后续请求缺省必备 Session 返回 `400`，Session 过期失效返回 `404`（Client 收到 `404` 应自动重新走 `initialize`）。部署上，无状态（Stateless）模式最易水平扩展，有状态（Stateful）模式则需要外部 Session 存储或粘性会话。
- **事件 ID 与断线续传**：SSE 帧带上单调 `id`（如 `stream_1:42`）后，断线重连时 Client 在 `GET /mcp` 中带上 `Last-Event-ID: stream_1:42`，Server 即可从断点重放遗漏事件（严禁把其他 stream 的事件串流重放）。另外牢记：**断开 HTTP 连接不等于取消任务**，真正取消需要发 MCP 的取消通知。

### 3. 旧版 `HTTP + SSE`（Legacy，仅作兼容）

早期版本拆分了两个端点：Client 先 `GET /sse` 建长连接，Server 推一个 `event: endpoint` 告知 `POST /message?sessionId=...` 地址；之后 Client 往 POST 端点发请求，却要从另一条 SSE 连接收响应。这种“请求与响应分离在两条连接上”的模型强依赖服务端状态，对负载均衡、背压控制和断线恢复极其不友好，因此已被 `Streamable HTTP` 取代。

如果 Host 需要同时兼容新老远程 Server，推荐按如下顺序自动探测：先对目标 URL 发 `POST initialize` -> 成功则走 `Streamable HTTP` -> 若返回 `400 / 404 / 405`，再降级尝试 `GET` 建立 SSE 并等待 `endpoint` 事件按旧协议运行。

## Host 侧解耦抽象：`McpTransport` 与 `McpClientSession`

为了不让业务代码和具体传输方式耦合，Host 侧一定要抽出一层极简的 `McpTransport` 接口，让 `McpClientSession` 只依赖抽象传输：

```ts
export type TransportMessageHandler = (message: unknown) => void

export interface McpTransport {
  start(onMessage: TransportMessageHandler): Promise<void>
  send(message: unknown): Promise<void>
  close(): Promise<void>
}

export class McpClientSession {
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()

  constructor(private readonly transport: McpTransport) {}

  async start() {
    await this.transport.start((message) => this.handleMessage(message))
    await this.initialize()
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        method,
        startedAt: Date.now()
      })
    })

    await this.transport.send({ jsonrpc: '2.0', id, method, params })
    return promise
  }

  async notify(method: string, params?: unknown) {
    await this.transport.send({ jsonrpc: '2.0', method, params })
  }

  private async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'my-host', version: '1.0.0' }
    })
    await this.notify('notifications/initialized')
  }

  private handleMessage(message: any) {
    if ('id' in message && ('result' in message || 'error' in message)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if ('error' in message) {
        pending.reject(new Error(message.error.message))
      } else {
        pending.resolve(message.result)
      }
    }
  }
}
```

拆开看这个设计的美感：`McpClientSession` 完全不知道底层跑的是 `stdio` 管道还是 `Streamable HTTP`，它只管递增 `nextId`、把回调存入 `pending` Map、在收到带相同 `id` 的响应时精准 `resolve` 或 `reject` 并清理 Map（真实生产环境还需补上单次请求超时清理和断连全量 reject 兜底）。这样只要替换 `McpTransport` 的实现类，整套协议握手、工具发现和调用逻辑都能无缝复用。

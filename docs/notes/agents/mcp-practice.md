---
title: MCP 实战
sidebarTitle: MCP 实战
---

# MCP 实战

如果说 Function Calling 解决了“大模型如何表达调用意图”，那么 **MCP（Model Context Protocol）** 解决的就是“宿主应用如何用同一套标准协议，去插拔各种外部工具和数据源”。

以前每接入一个新 Agent 客户端，你都得把查库、搜文档、读 Git 的胶水代码重写一遍；而 MCP 把这些能力抽成独立的 Server，通过标准的 JSON-RPC 2.0 协议对外暴露。不过动手写之前先摆正预期：如果你的小工具只在单个应用内部用，直接写普通本地函数更轻量；只有当你希望**跨进程隔离**，或者让**多个不同的 Agent 客户端复用同一套工具与数据服务**时，上 MCP 才真正划算。

## MCP 的四大核心原语

MCP Server 可以向客户端暴露四类能力，实战中建议**先把 `Tools` 打磨稳，再按需扩展 `Resources` 和 `Prompts`**：

| 原语 | 核心定位 | 控制权归属 | 典型例子 |
| --- | --- | --- | --- |
| **Tools** | 可执行动作（带输入 Schema，可能有副作用） | 模型按需决策调用 | 查数据库、搜文档、发 HTTP 请求、建工单 |
| **Resources** | 只读上下文数据（通过 URI 标识） | 宿主应用或用户选择注入 | 项目笔记 `notes://...`、表结构 `schema://...`、日志摘要 |
| **Prompts** | 可复用的交互模板（支持传参） | 用户显式触发选用 | 代码审查模板、线上排障模板 |
| **Sampling** | 反向能力：由 Server 请求 Client 代为调用大模型 | Client 审核后执行 | 服务端需要借助宿主模型做摘要或推理 |

这里有一条很清晰的设计边界：**只读数据放 `Resources`，带动作或计算的放 `Tools`**。千万不要在 `resources/read` 里偷偷改数据库状态，也不要把几十兆的大文件一股脑通过 Resource 吐出去。

## 两种传输层：stdio 与 Streamable HTTP

MCP 底层跑的是 JSON-RPC 2.0 消息，但怎么把消息从 Client 送到 Server，主流有两种传输（Transport）模式。

### 1. 本地进程通信：stdio 模式

适用于本地文件系统、本地 Git、开发环境只读数据库等私有工具。Client 直接把 MCP Server 拉起为一个子进程，通过标准输入输出管道通信：

<NoteFlow :steps="[
  { title: '拉起子进程', desc: 'MCP Client 启动本地 MCP Server 进程，接管其 stdin / stdout / stderr' },
  { title: '发送请求', desc: 'Client 将 UTF-8 编码的 JSON-RPC 消息按换行符分隔写入 Server 的 stdin' },
  { title: '处理并返回', desc: 'Server 从 stdin 逐行解析请求，执行完后把 JSON-RPC 响应写回 stdout' },
  { title: '独立日志通道', desc: 'Server 的一切调试日志、报错堆栈必须严格输出到 stderr' }
]" />

::: warning stdio 模式最容易踩的坑
**`stdout` 只能写合法的 MCP JSON-RPC 消息，绝对不能混入一行 `console.log` 或 `print` 调试日志！** 哪怕多打了一句 `"server started"`，Client 的 JSON 解析器就会当场崩溃，整个协议流直接断开。所有日志一律定向到 `stderr`。
:::

### 2. 远程服务通信：Streamable HTTP 模式

适用于远程部署、多用户共享、需要鉴权和监控的团队级 MCP 服务（新项目请直接采用 Streamable HTTP，取代早期拆成两个端点的旧版 HTTP+SSE 方案）。

在 Streamable HTTP 下，Client 统一向单个端点（如 `/mcp`）交互：通过 `POST /mcp` 发送 JSON-RPC 请求，Server 可以直接返回普通 JSON，也可以在需要流式进度或服务端主动推送时升级为 SSE（Server-Sent Events）流返回多条消息；Client 也可以通过 `GET /mcp` 建立服务端推送流。

远程暴露接口意味着暴露了攻击面，部署时必须卡死四条安全红线：
1. **严格校验 `Origin` 请求头**，防止恶意网页利用浏览器发起 DNS Rebinding 攻击访问本机或内网 MCP 服务；
2. **本地运行的 HTTP MCP Server 只绑定 `127.0.0.1`**，不要随手写成 `0.0.0.0` 暴露给局域网；
3. **远程服务必须接入标准认证鉴权**（如 OAuth 2.1 / Bearer Token）；
4. **工具内部依然要做细粒度业务权限校验**，不能因为通过了网关认证就裸奔。

## 一次完整会话的 JSON-RPC 协议交互

把底层的报文抓出来看一遍，MCP 其实非常直观，整个会话按“握手初始化 -> 发现能力 -> 执行调用”推进：

### 第一步：握手初始化（`initialize`）

Client 连上 Server 后，必须先发 `initialize` 协商协议版本（如 `2025-06-18`）和双方声明的能力集：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-06-18",
    "capabilities": {},
    "clientInfo": {
      "name": "my-agent-client",
      "version": "0.1.0"
    }
  }
}
```

Server 回传自己支持的 `capabilities`（如声明支持 `tools`、`resources`、`prompts`）和 `serverInfo`：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-06-18",
    "capabilities": {
      "tools": {},
      "resources": {},
      "prompts": {}
    },
    "serverInfo": {
      "name": "project-docs-server",
      "version": "0.1.0"
    }
  }
}
```

### 第二步：发现工具（`tools/list`）与执行调用（`tools/call`）

握手完成后，Client 发 `tools/list` 拉取可用工具清单。Server 返回的每个工具对象都包含 `name`、`description` 和标准 JSON Schema 格式的 `inputSchema`——这里的 `description` 会被宿主直接喂给大模型，务必写清适用边界，别偷懒只写工具名的字面翻译：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "tools": [
      {
        "name": "search_notes",
        "description": "Search internal project notes by keyword. Use for technical design and config lookup.",
        "inputSchema": {
          "type": "object",
          "properties": {
            "query": { "type": "string" }
          },
          "required": ["query"]
        }
      }
    ]
  }
}
```

当模型决定调用该工具时，Client 发出 `tools/call` 并在 `params` 里带上 `name` 和 `arguments`；Server 执行完毕后返回 `content` 数组（支持 `text`、图片、嵌入资源等多种块）和布尔标志 `isError`：

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "找到 3 篇相关笔记..."
      }
    ],
    "isError": false
  }
}
```

这里有个非常关键的错误处理细节：**工具执行发生业务错误（如参数越界、查无此记录、下游超时）时，应该在 `result` 里返回 `isError: true` 并附带可读的错误说明，而不是直接抛未捕获异常让 Server 进程崩掉**，这样大模型才能根据错误信息在下一轮自行修正。

### 第三步：读取资源（`resources/read`）与模板（`prompts/list` / `prompts/get`）

读取文档、表结构或日志摘要时，通过自定义 URI 方案（如 `notes://java-backend/index`、`schema://mysql/order_info`）发起 `resources/read`：

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "resources/read",
  "params": {
    "uri": "notes://java-backend/index"
  }
}
```

而 `Prompts` 则是服务端托管的带参模板（如 `review_java_service`，必填参数 `filePath`），方便团队统一代码审查或排障的话术规范。需要时刻牢记：Prompt 只是文本模板，绝对不能把权限控制藏在 Prompt 里代替运行时校验。

## 实战目录组织与安全边界

如果要给当前项目落地一个文档型 MCP Server，保持模块职责清晰、便于单测和扩展的目录结构如下：

<NoteTree :nodes="[
  {
    name: 'mcp-server/',
    children: [
      {
        name: 'src/',
        children: [
          { name: 'server.ts', note: '初始化 MCP Server 实例、注册传输层（stdio / Streamable HTTP）与统一鉴权中间件' },
          {
            name: 'tools/',
            note: '动作型工具实现（含独立参数校验与错误包装）',
            children: [
              { name: 'searchNotes.ts', note: 'search_notes(query, limit)' },
              { name: 'getNote.ts', note: 'get_note(path) —— 严格校验路径防目录穿越' }
            ]
          },
          {
            name: 'resources/',
            note: '只读资源映射（如 notes://agents/index）',
            children: [
              { name: 'notesResource.ts', note: '解析 URI 并返回受控只读内容' }
            ]
          },
          {
            name: 'prompts/',
            note: '可复用提示词模板（如 write_engineering_note）',
            children: [
              { name: 'writeNotePrompt.ts', note: '模板参数校验与消息装配' }
            ]
          }
        ]
      }
    ]
  }
]" />

最后再强调一次最容易麻痹大意的事：**MCP 只是通信协议，接入 MCP 绝不等于工具就安全了。** 尤其是本地 `stdio` 模式的 MCP Server，往往直接以当前登录用户的系统权限运行——Agent 能调通它，就意味着可能具备读写本机任意文件甚至执行命令的威力。因此在 Server 内部，参数 Schema 校验、用户权限校验、文件路径白名单、SQL 只读白名单、调用速率限制、敏感字段脱敏、全量日志审计，以及宿主侧的高危动作人工审批，一样都不能少。

把 MCP 和应用内普通工具函数放到一起看，定位就一目了然了：

| 对比维度 | 应用内普通工具函数 | MCP Server |
| --- | --- | --- |
| 调用边界 | 进程内函数调用 | 跨进程或跨网络标准协议 |
| 能力发现 | 代码硬编码注册 | 运行时通过 `tools/list` 动态发现 |
| 上下文资源 | 各自约定接口 | 统一 `resources/*` 与 `prompts/*` 原语 |
| 传输机制 | 内存直调，零序列化开销 | `stdio` 管道 / Streamable HTTP |
| 复用范围 | 强绑定当前应用 | 一次开发，所有兼容 MCP 的客户端通用 |

---
title: A2A 协议
sidebarTitle: A2A 协议
---

# A2A 协议

随着企业里落地越来越多的专业 Agent，一个新问题自然浮现出来：客服团队维护着一个“客服 Agent”，订单团队维护着一个“订单异常分析 Agent”，财务团队维护着一个“退款处理 Agent”——它们由不同团队、甚至不同框架和厂商开发，彼此看不到对方内部实现，怎么才能安全、标准化地互相发现并协作？

这就是 **A2A（Agent-to-Agent）协议**要解决的问题。先划清它的定位：**A2A 不是工具协议，也不是 MCP 的替代品。** MCP 解决的是“一个 Agent 如何连接工具与数据源”，多 Agent 框架解决的是“同一个进程/应用内部多个角色的编排”，而 A2A 面向的是**跨独立系统、跨团队、跨组织边界的远程 Agent 互操作**。如果只是同一个应用里的几个函数协作或查库，直接用普通函数或 MCP 即可，千万别为了时髦硬上 A2A。

## 五大核心协议对象

A2A 围绕“能力发现 -> 结构化通信 -> 异步任务状态机 -> 产物交付”抽象出了五个核心对象：

| 核心对象 | 职责与工程定位 |
| --- | --- |
| **Agent Card** | 远程 Agent 的“名片”与服务发现入口，声明身份、端点、技能清单、流式能力与认证方式 |
| **Message** | 调用方与被调用方之间交换的单条消息，携带角色（如 `user` / `agent`）和内容块 |
| **Part** | 消息或产物里的最小内容单元，支持 `text`（纯文本）、`file`（文件）和 `data`（结构化 JSON） |
| **Task** | 一次远程协作的生命周期载体，拥有唯一 `id` 和明确状态机，支撑长耗时异步交互 |
| **Artifact** | 远程 Agent 最终交付的结构化产物（报告、文件、JSON、图表或代码补丁） |

### 1. Agent Card：标准化的服务发现名片

调用一个陌生的远程 Agent 之前，Client 先拉取它的 Agent Card，一次性弄清“它是谁、能干什么、接口在哪、怎么鉴权、支不支持流式推送”：

```json
{
  "name": "order-analysis-agent",
  "description": "Analyze order anomalies and produce investigation reports.",
  "url": "https://agents.example.com/order-analysis",
  "version": "1.0.0",
  "capabilities": {
    "streaming": true,
    "pushNotifications": false
  },
  "skills": [
    {
      "id": "analyze_order",
      "name": "Analyze Order",
      "description": "Analyze a single order by orderNo."
    }
  ],
  "authentication": {
    "schemes": ["Bearer"]
  }
}
```

### 2. Message 与 Part：打破纯文本聊天的局限

跨系统协作如果只传一段自然语言，下游解析起来非常脆弱。A2A 让每条 `Message` 由多个异构 `Part` 组成，既能带自然语言意图（`kind: "text"`），又能并排附上强类型的结构化参数（`kind: "data"`）或二进制附件（`kind: "file"`）：

```json
{
  "role": "user",
  "parts": [
    {
      "kind": "text",
      "text": "分析订单 202606070001 为什么超时关闭"
    },
    {
      "kind": "data",
      "data": {
        "orderNo": "202606070001"
      }
    }
  ]
}
```

### 3. Task 状态机与 Artifact 交付

远程 Agent 处理复杂任务可能需要几十秒甚至几分钟，所以 A2A 不是同步的“一问一答”，而是围绕 `Task` 运转的状态机：

<NoteFlow :steps="[
  { title: 'submitted / working', desc: '任务已受理并正在远程执行，支持轮询或 SSE 流式订阅进度' },
  { title: 'input_required', desc: '远程 Agent 发现缺少关键信息（如缺用户授权或补充参数），显式挂起等待调用方补料，绝不凭空编造' },
  { title: 'completed -> Artifacts', desc: '任务完成并交付一个或多个结构化 Artifact（报告、JSON、补丁），调用方应直接解析产物而非只读最后一句聊天文本' },
  { title: 'failed / cancelled', desc: '执行失败或被主动取消，返回清晰错误码并完整记入 Trace' }
]" />

例如分析完订单后，远程 Agent 返回的 `Artifact` 长这样：

```json
{
  "artifacts": [
    {
      "name": "order-analysis-report",
      "parts": [
        {
          "kind": "text",
          "text": "订单超时关闭原因：支付未完成..."
        }
      ]
    }
  ]
}
```

## 完整调用链路与代码骨架

把“拉名片 -> 校验技能 -> 发任务 -> 等产物”串成一段典型的 TypeScript 调用逻辑：

```ts
async function callRemoteAgent(orderNo: string) {
  const card = await fetchAgentCard('https://agents.example.com/order-analysis')
  assertSkill(card, 'analyze_order')

  const task = await createTask(card.url, {
    message: {
      role: 'user',
      parts: [
        { kind: 'text', text: '分析订单异常' },
        { kind: 'data', data: { orderNo } }
      ]
    }
  })

  return waitForArtifacts(task.id)
}
```

拆解这几步的运行时要点：`fetchAgentCard` 动态拉取远端元数据（通常从约定路径获取并可做短周期缓存）；`assertSkill` 在真正发起任务前先确认远端确实具备 `analyze_order` 技能，避免盲目请求；`createTask` 创建远端任务并拿到全局 `task.id`（同时可兼作防重复执行的幂等追踪标识）；`waitForArtifacts` 依据 `card.capabilities.streaming` 决定是订阅 SSE 流还是轮询状态，遇到 `input_required` 时切回调用方补充信息，直到 `completed` 取出 `artifacts` 并做 Schema 校验。

## 跨系统认证、授权与异常处理

因为 A2A 跨越了团队甚至公司边界，安全绝不能掉以轻心——**千万不要因为对面也是个 Agent，就把内部数据全盘放开**。

在传输与身份层，A2A 服务端必须启用标准认证（Bearer Token、OAuth/OIDC、mTLS 或受控 API Key）；在业务授权层，调用方和被调用方都必须逐项核验四件事：当前发起请求的用户是否有权调用这个远程 Agent、该远程 Agent 是否有权访问目标订单或租户数据、是否允许跨租户流转，以及涉及写操作时是否需要前置人工审批。

面对分布式远程调用必然会遇到的各种异常，运行时要按场景做好兜底，**绝不能在失败时让上层模型自行脑补一份假报告**：

| 异常场景 | 工程兜底策略 |
| --- | --- |
| Agent Card 获取失败 | 触发降级逻辑或明确提示该专业能力暂时不可用 |
| 目标技能不存在 | 拦截不发请求，返回能力不足供编排层改派其他路径 |
| 认证鉴权失败（401 / 403） | 尝试刷新 OAuth Token，若仍无权限则直接拒绝并审计 |
| 返回 `input_required` | 暂停当前步骤，回传给调用方或用户补充缺失字段后再续跑 |
| 远程任务长时间超时 | 主动调用取消接口或切为异步回调通知，防止阻塞主线程 |
| 返回 Artifact 结构异常 | 触发 Schema 校验失败，记入 Trace 而非原样喂给下游 |
| 网络抖动导致重复请求 | 依托 `task.id` 或显式 `idempotencyKey` 防止远程重复下单/发信 |

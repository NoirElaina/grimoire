---
title: Human-in-the-loop
sidebarTitle: Human-in-the-loop
---

# Human-in-the-loop

很多人把 **Human-in-the-loop（HITL，人机协同审批）** 理解成“等 Agent 把活全干完了，最后弹一个确认按钮让用户点一下”。那种做法根本挡不住事故——如果 Agent 已经把邮件发出去了、把表删了、把钱扣了，事后确认没有任何意义。

真正的 HITL 必须卡在**高风险动作真正执行之前**：运行时拦截工具调用、持久化当前状态并挂起工作流、把人类能看懂的上下文与影响面展示出来，允许人做出批准、修改参数、拒绝、补充信息甚至转交他人的决策，最后再把决策回填并恢复执行。

## 卡在工具调用前的硬性防线

HITL 的触发权**绝对不能交给大模型自己决定**——模型可以在解释里说明为什么想调这个工具，但“要不要拦截审批”必须由宿主运行时根据工具元数据和实时参数做确定性裁决。整个拦截链路紧贴在工具协议之上：

<NoteFlow :steps="[
  { title: '1. 模型发出 tool_call', desc: '模型请求执行某工具并给出参数' },
  { title: '2. Schema 校验与风险判定', desc: '宿主校验参数合法性，查 ToolRiskPolicy 判定风险等级' },
  { title: '3. 挂起并持久化状态', desc: '命中审批策略时，将 ApprovalState 落盘数据库并暂停当前 Run' },
  { title: '4. 人类审阅与决策', desc: '审批 UI 展示可读摘要与 dry-run 影响面，人做出 approve / edit / reject 等决策' },
  { title: '5. 恢复执行与回填', desc: '加载持久化状态应用决策：放行执行或把拒绝/过期原因包装成 tool_result 回填模型' }
]" />

运行时一般把工具按副作用分为四个风险等级，用显式的策略对象（`ToolRiskPolicy`）来绑定审批要求：

| 风险等级 | 典型工具例子 | 运行时默认策略 |
| --- | --- | --- |
| `low` | 搜索内部文档、读取只读日志 | 鉴权通过后直接自动执行 |
| `medium` | 生成本地草稿、创建待审核文件 | 可按业务配置是否开启审批 |
| `high` | 给客户发邮件、修改业务数据库、提交 PR | 强制执行前人工审批 |
| `critical` | 删除生产数据、发起真实支付、修改系统权限 | 强制审批 + 二次确认（或多人复核） |

对应的策略声明结构非常清晰：

```ts
type ToolRiskPolicy = {
  toolName: string
  riskLevel: 'low' | 'medium' | 'high' | 'critical'
  approvalRequired: boolean
}
```

实际工程里还可以更精细——比如同一个 `execute_sql` 工具，运行时解析 AST 后发现是只读 `SELECT` 就定为 `low` 直接放行，一旦检测到 `UPDATE` 或 `DELETE` 就动态升级为 `high` / `critical` 强制拦截。

## 审批 Payload 与审批 UI：让人看懂“将要发生什么”

线上最糟糕的审批弹窗，就是屏幕中央蹦出一句 `"Agent wants to continue. Approve?"`，或者直接把一坨晦涩的原始 JSON 甩在用户脸上。人看不懂后果，久而久之就会产生“审批疲劳”，看都不看直接一路点同意，审批机制形同虚设。

一份合格的审批 Payload 必须回答六个核心问题——**谁发起的、要调什么工具、影响哪些对象、具体参数是什么、能不能撤销、不批准会怎样**，最好还能附带一次 **dry-run（演练预估）** 结果：

```json
{
  "runId": "run_123",
  "toolCallId": "call_456",
  "tool": "send_email",
  "risk": "high",
  "reason": "Send payment reminder to customer",
  "arguments": {
    "to": "a***@example.com",
    "subject": "订单待支付提醒",
    "bodyPreview": "你的订单将在 30 分钟后关闭..."
  },
  "dryRun": {
    "willSendEmail": true,
    "recipientCount": 1
  }
}
```

落到前端审批 UI 上，主视图一定要呈现**人类一眼可读的动作摘要**（任务目标、Agent 当前计划、高风险工具名、脱敏后的参数摘要、影响对象数量、dry-run 结果、操作按钮，以及查看历史 Trace 的跳转入口），原始 JSON 折叠到“展开详情”里供研发排查即可。

## 不只有同意和拒绝：六种决策分支

真实业务里，人的意图往往不是非黑即白。比如 Agent 拟好了一封发给客户的邮件，大方向没错但语气太硬，如果只有“同意”和“拒绝”两个按钮，用户拒绝后还得让模型重新生成一轮，体验极差。生产级 HITL 应该支持六种标准决策：

| 决策类型 | 语义与运行时处理方式 |
| --- | --- |
| **`approve`** | 原封不动按模型生成的参数放行执行 |
| **`edit`** | 人工在 UI 上直接修改参数（如改邮件标题和正文），运行时用修改后的参数重新校验 Schema 后执行 |
| **`reject`** | 拦截不执行，并将用户填写的拒绝原因包装成 `tool_result` 回填模型，引导它换方案或终止 |
| **`respond`** | 不急着批准也不直接拒，而是由用户补充缺失的上下文信息让模型继续推理 |
| **`delegate`** | 当前审批人权限不够，把审批单转派给更高权限的管理员或负责人 |
| **`timeout`** | 超过预设等待时间无人响应，自动触发取消、降级或告警升级 |

其中 `edit` 分支的回传非常直观：

```json
{
  "decision": "edit",
  "arguments": {
    "subject": "订单支付提醒",
    "body": "请在 30 分钟内完成支付。"
  }
}
```

## 持久化恢复、超时策略与审计闭环

设计 HITL 的后端状态机时，有一条铁律：**绝对不能把待审批状态只放在应用进程内存里**。人类审批人可能正在开会，几个小时甚至第二天才点开链接，期间服务可能已经发版重启或缩容漂移了。

因此每次挂起都必须把完整的 `ApprovalState` 落盘到持久化存储（如关系数据库或 LangGraph 的持久化 Checkpointer）：

```ts
type ApprovalState = {
  runId: string
  toolCallId: string
  status: 'waiting' | 'approved' | 'edited' | 'rejected' | 'expired'
  requestedAt: string
  decidedAt?: string
  decidedBy?: string
  decisionPayload?: unknown
}
```

当审批接口收到前端回调时，按 `runId` 重新加载上下文状态、校验该审批单仍处于 `waiting`（防重复点击触发二次执行），再应用决策唤醒执行流：

```ts
async function resumeAfterApproval(runId: string, decision: ApprovalDecision) {
  const state = await loadRunState(runId)
  applyDecision(state, decision)
  return continueRun(state)
}
```

审批单也不能永远无限期挂着。系统要针对不同风险级别配好**超时状态机**（`waiting` 可流转为 `approved`、`rejected`、`expired` 或 `escalated`）：低风险动作超时几分钟可直接自动取消；高风险动作超时后宁可标记 `expired` 也不得静默自动放行；如果是紧急线上告警处理，超时后则自动 `escalated` 升级给备选值班人。特别注意：**一旦超时过期，唤醒模型时必须明确告诉它“审批已超时过期，该工具未执行”**，防止模型产生错觉以为动作已经完成了。

最后，每一次审批交互都要写入不可篡改的**审计日志**：

```json
{
  "runId": "run_123",
  "toolCallId": "call_456",
  "tool": "send_email",
  "risk": "high",
  "requestedBy": "agent",
  "decidedBy": "user_10001",
  "decision": "approve",
  "createdAt": "2026-06-07T10:00:00Z",
  "decidedAt": "2026-06-07T10:03:00Z"
}
```

这套日志不仅在出事故时能说清“是谁、在什么时间、基于什么上下文批准的”，平时更是优化 Agent 策略的宝藏——定期统计哪些工具被频繁 `reject` 或 `edit`，就能立刻发现是工具描述写偏了、模型参数生成不稳定，还是风险分级定得太松或太严，从而持续校准整个系统的安全与效率边界。

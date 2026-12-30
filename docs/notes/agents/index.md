---
title: Agents 总览
sidebarTitle: 专题首页
---

# Agent 学习笔记

AI Agent 开发听起来概念满天飞，但剥开各家框架的包装后，底层落地的核心就四件事：**模型怎么在可控循环里驱动工具、上下文和知识检索怎么喂得准、多步编排与人工审批怎么兜住风险、以及怎么用评测和协议把整套系统稳定推上线**。

这个专题按“AI 协作规范 -> Agent 运行地基 -> 编排协作与评测 -> 底层协议参考”四条主线组织，每一篇都直奔工程问题本身，而不是堆砌框架名词。

## 知识脉络

<NoteTree :nodes="[
  {
    name: 'AI Agent 工程知识图谱',
    children: [
      { name: 'AI 协作与工程规范', note: '产品规范提示词 -> SDD 规范驱动开发 -> Harness Engineering 运行支架' },
      {
        name: 'Agent 运行地基',
        children: [
          { name: '核心循环与工具', note: 'Agent 主循环 -> 工具调用协议 -> ReAct 与运行控制' },
          { name: '记忆与上下文', note: '上下文预算、短期历史、长期记忆写入与压缩策略' },
          { name: 'RAG 检索增强', note: '向量检索基础 -> 长文档切片 -> Cross-Encoder Rerank -> 系统评测' },
          { name: 'MCP 实战', note: 'stdio / Streamable HTTP 传输、工具发现与权限隔离' }
        ]
      },
      {
        name: '编排、审批与评测',
        children: [
          { name: '工作流与多智能体', note: 'LangGraph 状态图与持久化执行 -> 多 Agent 协作模式' },
          { name: '风控与跨 Agent 互联', note: 'Human-in-the-loop 人工审批 -> Agent 离线/在线评测 -> A2A 协议' }
        ]
      },
      { name: '底层协议参考', note: '工具调用模板、SSE 流式响应、MCP 协议详解、MCP vs Skills 边界' }
    ]
  }
]" />

## 篇目导读

### AI 协作与工程规范

| 笔记 | 核心内容 |
| --- | --- |
| [产品规范提示词](/notes/agents/product-spec-prompt) | 把模糊需求改造成工程输入：边界、技术栈、接口与表结构、阶段拆分与可测验收 |
| [SDD 规范驱动开发](/notes/agents/spec-driven-development) | `Spec -> Plan -> Tasks -> Implement -> Verify -> Review` 闭环，Spec Kit 与 OpenSpec 选型 |
| [Harness Engineering](/notes/agents/harness-engineering) | 从改 Prompt 转向搭支架：Context、Control、Tools、Runtime、Evaluation 五大工程模块 |

### Agent 运行地基

| 笔记 | 核心内容 |
| --- | --- |
| [Agent 主循环](/notes/agents/agent-main-loop) | 运行态数据结构、预算守卫、结构化工具调用、结果回填、终止条件与全链路 Trace |
| [工具调用协议](/notes/agents/tool-calling-protocol) | JSON Schema 契约、`tool_call_id` 关联、参数校验、错误结构化回填与权限分级 |
| [ReAct 与运行控制](/notes/agents/react-agent-runtime-control) | ReAct 推理-行动循环、Middleware 拦截、最大轮数、循环检测与防失控机制 |
| [上下文与记忆](/notes/agents/context-memory) | System / History / RAG / Workspace State 分层装配、记忆写入门禁与分级压缩 |
| [RAG 向量检索](/notes/agents/rag-vector-retrieval-basics) | Embedding、向量库与 ES 混合检索切换、`Recall@5`、过拟合与评测集迭代 |
| [RAG 长文档切片](/notes/agents/rag-chunking-strategy) | 切片粒度、Overlap 重叠、Markdown/代码结构化切片与父子文档检索（Parent-Child） |
| [RAG Rerank](/notes/agents/rag-rerank-cross-encoder) | Bi-Encoder 召回与 Cross-Encoder 精排的两阶段架构、延迟与成本权衡 |
| [RAG 系统评测](/notes/agents/rag-evaluation-metrics) | `Recall@K`、MRR、Context Precision、Faithfulness、引用溯源、拒答率与线上监控 |
| [MCP 实战](/notes/agents/mcp-practice) | `stdio` 与 `Streamable HTTP`、`initialize` 握手、`tools/list`、`tools/call` 与安全治理 |

### 编排、审批与评测

| 笔记 | 核心内容 |
| --- | --- |
| [LangGraph 工作流](/notes/agents/langgraph-workflow) | `StateGraph`、Node/Edge 状态流转、Checkpointer 持久化、`thread_id` 与断点续跑 |
| [多 Agent 协作](/notes/agents/multi-agent-collaboration) | Handoff、Supervisor、流水线、并行、Review、Blackboard 模式与协作失控治理 |
| [Human-in-the-loop](/notes/agents/human-in-the-loop) | 高风险审批点、`interrupt` 挂起恢复、审批状态机、审计日志与超时兜底 |
| [Agent 评测](/notes/agents/agent-evaluation) | 任务成功率、工具选择与参数准确率、安全拒答、Token 成本与 Trace 回放 |
| [A2A 协议](/notes/agents/a2a-protocol) | Agent Card 能力发现、Message/Part、Task 生命周期与 Artifact 跨系统协作 |

### 底层协议参考

| 笔记 | 核心内容 |
| --- | --- |
| [工具调用模板](/notes/agents/tooling-template) | 生产级函数工具的入参 Schema、出参结构、超时与错误协议模板 |
| [SSE 流式响应](/notes/agents/sse-streaming) | `text/event-stream` 协议帧、事件类型设计、断线重连与前后端流式对接 |
| [MCP 协议](/notes/agents/mcp-protocol) | JSON-RPC 2.0 报文、Tools / Resources / Prompts 原语与完整协议生命周期 |
| [MCP vs Skills](/notes/agents/mcp-vs-skills) | MCP、Skills、Function Calling、A2A 四者各自的抽象层次与组合边界 |

## 推荐学习顺序与动手前的六条底线

建议按顺序推进：先读完「AI 协作」三篇，建立用规范和支架约束 Agent 的工程意识；再顺着「Agent 地基」从 [Agent 主循环](/notes/agents/agent-main-loop) 一路打通工具调用、上下文记忆、RAG 与 MCP；接着攻克「编排与协作」里的状态图、审批和评测；最后把「协议参考」当作手边字典按需查阅。

真正动手写自己的 Agent 运行时之前，别急着追最新框架名，先在架构图上把六个问题敲死：

- **主循环边界**：一次用户请求最多触发几轮模型调用，什么条件强制终止，防止死循环烧干账单。
- **工具执行隔离**：模型只能输出“调用意图”，真正执行前必须由程序完成 Schema 校验、权限校验、超时控制和审计落盘。
- **上下文预算**：哪些规则必须常驻 System Prompt，哪些进检索库按需召回，超预算时按什么优先级压缩或裁剪。
- **人工审批门禁**：写文件、执行 Shell 命令、发外部消息、扣款、删数据这类有副作用的动作绝不默认静默放行。
- **全链路可观测**：每一轮模型输入输出、工具参数与返回值、报错堆栈、Token 消耗与延迟必须进 Trace，支持事后完整回放。
- **评测回归闭环**：上线前绝不能只靠手工跑两三个 Demo 觉得“还行”，必须用固定回归集持续验证工具准确率、回答忠实度与安全拒答。

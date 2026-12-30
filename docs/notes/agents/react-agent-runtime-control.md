---
title: ReAct Agent 与运行控制
sidebarTitle: ReAct 与运行控制
---

# ReAct Agent 与运行控制

先排一个最容易让人看错的雷：这里的 **ReAct** 跟前端的 React 框架没有任何关系，它是论文 *Synergizing Reasoning and Acting in Language Models* 提出的一种范式缩写，代表 **Reasoning + Acting（推理与行动交替）**。

在早期的纯问答模式里，模型只能一口气把答案憋出来，中间没法查资料也没法试错；而 ReAct 把单次生成拆成了“思考下一步 -> 选动作调工具 -> 观察工具返回的客观结果 -> 修正计划 -> 继续或收尾”的动态闭环。如今绝大多数 tool-calling agent、coding agent 和 browser agent，本质上都是 ReAct 思路的工程化演进。

## 从论文范式到工程架构

论文里经典的输出格式会把思考过程和动作都写在明文里：

```text
Thought: 我需要查询订单状态
Action: get_order_status(orderNo="O10086")
Observation: 订单状态是 PAID
Thought: 已支付订单不应该取消
Answer: 该订单已支付，不会被超时取消。
```

到了实际工程里，你并不需要（很多时候也不应该）强迫模型在文本里手写 `Thought:` / `Action:` 这种脆弱的正则格式，而是直接利用模型原生的结构化 Function Calling（推理模型还会把 `Thought` 放在隐藏的思考链里），运行时的真实流转就变成了清晰的闭环：

<NoteFlow :steps="[
  { title: 'Context Builder', desc: '按预算组装 system 规则、历史对话、RAG 证据、记忆与当前可用工具列表' },
  { title: 'Model 推理', desc: '判断是否已掌握足够信息：够了就直接输出 final answer，不够则生成 tool call' },
  { title: 'Tool Router & Middleware', desc: '根据 tool name 定位执行器，并依次经过权限校验、限流、审批与参数护栏' },
  { title: 'Tool Executor', desc: '执行本地函数、业务 API 或 MCP 工具，产出结构化 Observation' },
  { title: 'State / Trace & Stop Controller', desc: '把 Observation 写入状态库与链路追踪，检查轮数上限与死循环，决定继续下一轮还是退出' }
]" />

把这套架构里的核心模块拆开看，每个组件各司其职，缺一不可：

| 模块 | 核心职责 |
| --- | --- |
| **Context Builder** | 组装 system 指令、压缩后的历史、RAG 片段、记忆与当轮可见的工具定义 |
| **Model** | 负责意图推理与决策，只输出最终文本或结构化 `tool_call`，不碰外部副作用 |
| **Tool Registry** | 维护工具的元数据目录：名称、描述、JSON Schema、风险等级与权限要求 |
| **Tool Router** | 根据模型返回的 `name` 路由到对应的本地函数、HTTP 客户端或 MCP Server |
| **Middleware** | 挂在主循环各个生命周期节点上的切面拦截层，负责硬性运行控制 |
| **Tool Executor** | 负责实际执行、超时中断、受控重试与结果脱敏裁剪 |
| **State Store** | 持久化对话消息、工具观察结果与阶段任务状态，支撑断点续跑 |
| **Trace** | 全量记录每轮的上下文快照、模型选择、工具入参/出参、Token 消耗与耗时 |
| **Stop Controller** | 强制执行最大轮数、总超时、用户取消与死循环熔断 |

## 模型如何选工具：决定路由质量的关键

模型并不具备透视你代码库的能力，它能看到的只有你塞进请求里的工具定义：

```json
{
  "name": "search_docs",
  "description": "用于搜索本项目文档和技术笔记。适合回答“已有笔记里怎么写”“某个配置是什么意思”；不适合查询实时新闻、外部网页或执行代码。",
  "input_schema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "要搜索的问题或关键词"
      }
    },
    "required": ["query"]
  }
}
```

模型在底层注意力计算时，是把用户意图和每个工具的 `name`、`description`、`input_schema` 放在同一个上下文窗口里做语义对齐。所以工具选得准不准，从来不是玄学，直接取决于四个可见因素：

1. **描述有没有划清正负边界**：像 `search: useful for search` 这种废话几乎必然导致误调用。一份好描述必须同时写清**什么时候用**、**什么时候不用**、输入输出是什么以及风险在哪。
2. **工具数量有没有失控**：一旦你把几十上百个功能重叠的工具一股脑全塞给模型，注意力会被严重稀释，立刻出现选错工具、反复试探相似工具、参数张冠李戴，甚至误触高风险工具的问题。解决思路不是硬写更长的 Prompt，而是按任务阶段**动态暴露工具白名单**、合并高度相似的工具、用前置 Router 先选出工具组，并用 Middleware 过滤掉当前用户无权使用的工具。
3. **Schema 字段是否足够自解释**：每个参数都应该有精准的 `description`、类型约束和枚举值。
4. **上下文是否干净**：如果历史消息里混杂了大量无关的旧任务或脏日志，会直接污染模型这一轮的工具选择判断。

## Middleware：像 Web 洋葱模型一样接管主循环

如果把 ReAct 主循环比作一台发动机，**Middleware（中间件）**就是装在油路和刹车上的控制阀。它本身不是给模型调的业务工具，而是插在运行生命周期里的切面拦截器——在 OpenAI Agents SDK 里对应 `hooks`、`guardrails` 和 `tool guardrails`，在 LangChain / LangGraph 里则直接体现为 `middleware` 或图里的控制节点。

就像后端 Web 框架里一个请求要依次穿过“鉴权 -> 日志 -> 限流 -> 业务 Handler -> 响应包装”一样，Agent 主循环也暴露出一组标准的拦截点：

<NoteTree :nodes="[
  {
    name: 'Agent 主循环生命周期钩子',
    children: [
      { name: 'before_agent', note: '任务启动前初始化会话状态、加载用户权限与工具白名单' },
      { name: 'before_model', note: '发给模型前动态注入系统提示词、压缩过长历史、对用户输入做 PII 脱敏' },
      { name: 'wrap_model_call', note: '包裹模型调用本身：按任务难度路由大小模型、处理 429/5xx 退避重试、统计 Token' },
      { name: 'after_model', note: '模型返回后检查输出合规性、脱敏响应、探测是否陷入重复思考' },
      { name: 'wrap_tool_call', note: '工具执行前后最关键的防线：Schema 校验、权限检查、次数限流、高风险人工审批、结果压缩' },
      { name: 'after_agent', note: '整个任务收尾时落盘最终状态、上报完整 Trace 与耗时指标' }
    ]
  }
]" />

把这些横切关注点收拢到 Middleware 里，有两个巨大的工程好处：一是业务工具本身保持纯粹，不用在每个函数里重复写鉴权、日志和脱敏；二是所有安全红线都落在**确定性的宿主代码**里，而不是寄希望于模型自觉遵守 Prompt。

## 用硬规则限制工具调用

永远不要在 Prompt 里写一句“请你最多调用 3 次工具，不要删库”就觉得万事大吉。提示词只是软引导，生产环境必须用六道硬规则把风险锁死：

1. **按任务收窄工具白名单**：写文档的任务只暴露 `read_file`、`search_docs`、`apply_patch`，压根不要把 `delete_database`、`send_email`、`deploy_prod` 放进工具列表里——模型看不见，就不可能误调。
2. **风险分级**：按 `read`（直接放行）、`write`（严格权限检查）、`external`（需人工审批）、`destructive`（默认禁止或强审批）四级管控。
3. **双层调用次数上限**：既限制单次运行的总调用数，也按工具名单独设限，防止某个高成本或带副作用的工具被刷爆：
   ```json
   {
     "maxToolCallsPerRun": 20,
     "maxCallsPerTool": {
       "search_docs": 5,
       "shell": 8,
       "send_email": 1
     }
   }
   ```
4. **参数范围硬限制**：工具级护栏直接解析参数内容。比如 Shell 工具只放行 `npm test`、`git diff`、`rg` 等白名单命令，拦截 `rm -rf`、格式化或外传密钥；SQL 工具只放行 `SELECT`，拦截 `DROP`、`TRUNCATE` 和不带 `WHERE` 的 `UPDATE`。
5. **高风险人工审批（HITL）**：命中 `external` 或 `destructive` 级别时暂停执行，向用户展示待执行工具名、完整参数与风险说明。审批结果有三种明确分支：`approve`（按原参数放行）、`edit`（人工修改参数后执行）、`reject`（拒绝执行，并把拒绝原因作为 `tool_result` 回填给模型，让它换方案）。
6. **死循环检测（Loop Detector）**：持续监控状态轨迹——一旦发现同一个工具用完全相同的参数重复调用、连续多次工具报错、或者模型反复用几乎一样的关键词搜索，立刻触发熔断，停止盲目重试，转而总结卡住的原因让模型换策略，必要时直接交还给用户。

## 为什么工程上常把默认上限设为“五轮”？

在很多 Agent 框架和教程里，你经常会看到 `max_tool_rounds = 5` 这个数字。先说清楚：**“五轮”根本不是什么金科玉律，它只是一个经验性的默认保护阈值，而不是能力上限。**

之所以普遍选在 5 轮左右，背后是很现实的工程权衡：绝大多数常规问答和检索任务在 1 到 3 轮内就能收敛；如果一个常规任务跑满 5 轮还没拿到答案，大概率已经遇到了工具返回缺信息、参数理解偏差或检索死循环，继续放任它跑下去，只会导致 Token 成本和延迟线性飙升、上下文噪声越滚越大。

不同业务形态应该按实际复杂度动态调整这个阈值：

| 业务场景 | 建议最大轮数 | 工程原因 |
| --- | --- | --- |
| 普通问答 + 单次检索 | 2 ~ 3 轮 | 查一次资料基本就能组织回答，超过 3 轮多半在空转 |
| RAG + 重排 + 核对引用 | 3 ~ 5 轮 | 允许模型在首次检索不足时改写 query 再补查一两轮 |
| Coding Agent 小改动 | 5 ~ 10 轮 | 需要经历“读文件 -> 查引用 -> 改代码 -> 跑测试 -> 修报错”多步闭环 |
| 长周期复杂工作流 | 不靠单 run 硬撑 | 拆分成多个阶段节点并落盘 Checkpoint，由状态机编排推进 |

当真的触碰到轮数上限时，不要冷冰冰地抛一个 500 错误给用户。更体面的做法是让运行时收口：输出目前已经查到的阶段性进展、明确归纳卡在哪里、给出换工具或拆分任务的建议，然后把决策权交回给用户。

## 把运行控制串成可落地的核心主循环

把上面的 Context Builder、工具策略、人工审批、超时执行、死循环检测和轮数控制拼在一起，一个生产可用的 ReAct 控制器骨架大概长这样：

```python
def run_agent(user_input, tools, max_rounds=5):
    state = init_state(user_input)

    for round_index in range(max_rounds):
        model_request = build_context(state, tools)
        model_response = call_model(model_request)

        trace_model_call(model_request, model_response)

        if model_response.final_answer:
            return model_response.final_answer

        for tool_call in model_response.tool_calls:
            if not tool_policy.allow(tool_call, state):
                state.add_tool_result(reject_tool_call(tool_call))
                continue

            if approval_required(tool_call):
                decision = request_approval(tool_call)
                if decision.reject:
                    state.add_tool_result(reject_tool_call(tool_call))
                    continue
                tool_call = decision.edited_tool_call

            result = execute_tool_with_timeout(tool_call)
            state.add_tool_result(result)

        if loop_detector.detect(state):
            return summarize_stuck_state(state)

    return ask_user_or_handoff(state)
```

这段逻辑里有两个最容易踩坑、却决定线上排障效率的细节。第一是**错误回填的可读性**：如果工具报错时你只回传一个干巴巴的 `"Error"`，模型根本不知道是参数错了还是服务挂了，下一轮大概率原封不动再错一次；返回带 `errorCode`、具体 `message`（例如 `limit must be <= 20`）和 `retryable` 标记的结构化 JSON，才能真正激活模型的自纠能力。第二是**全量 Trace**：少了 `trace_model_call`，线上一旦出现答非所问或误操作，你根本无从查证模型是哪一轮开始跑偏的、参数是从哪段上下文里凑出来的。把每一次推理和每一次工具交互都留痕，ReAct 才算真正可控。

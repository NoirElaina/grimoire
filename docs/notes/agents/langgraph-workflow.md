---
title: LangGraph 工作流
sidebarTitle: LangGraph 工作流
---

# LangGraph 工作流

先泼一盆冷水：**不是所有 Agent 都需要上图框架。** 如果你的场景只有一两轮简单的工具调用、没有复杂分支、不需要跨小时断点恢复、也没有人工中途审批，直接写一个几十行的 `while/for` ReAct 主循环比强行引入图框架清爽得多——图框架必然带来状态建模成本、节点拆分成本和调试复杂度。

LangGraph 真正发光的舞台，是那些**有明确状态流转、有条件分支、需要持久化断点恢复（Durable Execution）、且经常要停下来等人类审批**的生产级长任务工作流。用一句话建立直觉：**`StateGraph` 本质上是一台带持久化快照的有状态流程图引擎**（底层借鉴了 Pregel 模型的超步执行机制，每个超步推进节点并归约状态更新）。

## 核心概念与最小运行骨架

LangGraph 的抽象非常克制，核心就七个概念：

| 核心概念 | 职责与底层含义 |
| --- | --- |
| **`State`** | 贯穿整张图的共享状态数据结构（通常用 `TypedDict` 或 Pydantic 定义），支持按字段配置 Reducer 归约更新 |
| **`Node`** | 图里的执行单元（Python 函数），接收当前完整 `State`，只返回需要修改的局部字典 |
| **`Edge`** | 确定性的固定流转边，把上一个节点连到下一个节点（以及内置起点 `START`、终点 `END`） |
| **`Conditional Edge`** | 条件路由边，调用路由函数读取最新 `State` 后动态决定下一跳去哪个节点 |
| **`Checkpointer`** | 状态持久化器，在图执行的关键边界自动保存状态快照，支撑故障恢复与时间旅行调试 |
| **`Thread ID`** | 一次可恢复工作流实例的唯一会话标识，Checkpointer 靠它隔离不同任务的历史快照 |
| **`Interrupt`** | 原生挂起原语，在节点内主动暂停图的执行并落盘，等待外部人工决策后再无缝恢复 |

看一个最小可运行的 `StateGraph`，感受一下这些类和方法怎么串在一起：

```python
from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class AgentState(TypedDict):
    task: str
    plan: str
    result: str

def plan_node(state: AgentState):
    return {"plan": f"Plan for: {state['task']}"}

def execute_node(state: AgentState):
    return {"result": f"Executed: {state['plan']}"}

builder = StateGraph(AgentState)
builder.add_node("plan", plan_node)
builder.add_node("execute", execute_node)
builder.add_edge(START, "plan")
builder.add_edge("plan", "execute")
builder.add_edge("execute", END)

graph = builder.compile()
output = graph.invoke({"task": "write Redis note"})
```

拆解这段代码的执行机制：
- `StateGraph(AgentState)` 用 `AgentState` 的 Schema 初始化图构建器，声明状态里有哪些字段。
- `plan_node` 和 `execute_node` 都只返回局部字典（例如 `{"plan": ...}`），LangGraph 引擎会自动把局部更新合并回全局 `State`，不需要在节点里手动拷贝整个字典。
- `builder.compile()` 把静态拓扑编译成可执行的 `CompiledStateGraph`（如果有不可达节点或非法边，编译阶段就会报错）；随后调用 `graph.invoke(...)` 沿 `START -> plan -> execute -> END` 依次推进。

## State、Node 与 Conditional Edge 的工程设计

实际落地时，最考验功力的不是调 API，而是把 **State 切干净、把 Node 拆小、把分支显式化**。

**State 不要做成什么都往里扔的大杂烩**，它应该清晰表达当前目标、进度、产物和审批状态，而把超长的对话原文或构建日志裁剪或改存外部引用 ID：

```python
class CodingState(TypedDict):
    task: str
    plan: list[str]
    current_step: int
    files_touched: list[str]
    tool_results: list[dict]
    approval: dict | None
    final_answer: str | None
```

**Node 要遵循“小、单一职责、可单测、可重放”**。坏的节点会把规划、查库、改文件、发通知全写在一个大函数里，一旦中途报错根本不知道恢复到哪一步；好的节点输入确定、只做一件明确的事并返回清晰的局部状态更新：

```python
def review_plan(state: CodingState):
    if len(state["plan"]) == 0:
        return {"approval": {"required": True, "reason": "empty plan"}}
    return {}
```

紧接着用 **`add_conditional_edges`** 把业务分支显式画在图上，而不是藏在节点内部的深层 `if/else` 里：

```python
def route_after_plan(state: CodingState):
    if state.get("approval", {}).get("required"):
        return "approval"
    return "execute"

builder.add_conditional_edges(
    "plan",
    route_after_plan,
    {
        "approval": "approval",
        "execute": "execute"
    }
)
```

`add_conditional_edges` 的三个参数分别是：起始节点名 `"plan"`、负责读状态返回路由键的函数 `route_after_plan`、以及把路由键映射到目标节点名的字典。这样无论是“需要审批 vs 直接执行”“继续检索 vs 结束”“重试 vs 转人工”，整张图的流转逻辑一眼就能看透。

## Durable Execution：Checkpoint 与持久化模式

LangGraph 相比手写循环最大的杀手锏，是原生支持 **Durable Execution（持久化可恢复执行）**。只要编译图时挂上持久化存储的 `Checkpointer`（比如生产环境的 PostgreSQL / SQLite Checkpointer，千万别在生产用仅存内存的 `MemorySaver`），并在每次调用时传入稳定的 `thread_id`：

```python
config = {"configurable": {"thread_id": "task-20260607-001"}}
graph.invoke(input_state, config=config)
```

引擎就会把每一步的状态快照绑定到 `task-20260607-001` 下落盘。即便进程中途 OOM 崩溃、发布重启，或者停下来等人工审批等了三个小时，再次用同一个 `thread_id` 唤醒，图也能精准接着断点往下跑，排查 Bug 时还能回溯任意历史节点的完整状态。

但要真正实现**安全可恢复**，节点代码必须配合一条硬原则：**带外部副作用的操作（发邮件、写库、扣款、调第三方写接口）必须包进幂等保护或独立 Task 中**。因为故障恢复时，正在执行中断的那个节点可能会被重放一遍，如果副作用没做幂等键或状态去重，就会导致重复发信或重复扣款。

同时，LangGraph 提供了三种不同粒度的 **Durability（持久化）策略**，工程上要按业务风险和吞吐量做权衡：

| 持久化模式 | 落盘时机 | 性能与可靠性权衡 | 适用场景 |
| --- | --- | --- | --- |
| `exit` | 整个图执行退出时才保存 | 性能开销最低，中途宕机丢失中间进度 | 低风险、耗时短的常规流程 |
| `async` | 后台异步落盘快照 | 性能与可靠性的折中，宕机可能丢最后一步 | 大多数中高并发业务工作流 |
| `sync` | 每一步推进前同步落盘 | 可靠性最高，但每步都有存储 I/O 延迟 | 高风险、长周期、涉及资金或审批的流程 |

## 用 `interrupt` 与 `Command` 实现原生 Human-in-the-loop

在传统写法里，人工审批往往做成“先全部跑完，最后弹个确认框”，或者自己写一堆轮询数据库的状态机。LangGraph 用 `interrupt()` 和 `Command` 把挂起与恢复直接融入了节点控制流：

<NoteFlow :steps="[
  { title: '1. 执行到审批节点', desc: '节点调用 interrupt(payload)，引擎自动保存当前 Checkpoint 并立刻暂停返回' },
  { title: '2. 展示上下文等待人工', desc: '前端读取挂起负载展示给审批人；即使等待数小时，后端进程也不占用线程资源' },
  { title: '3. 人工提交决策恢复', desc: '后端携带同一 thread_id 传入 Command(resume=decision) 唤醒图执行' },
  { title: '4. 按决策动态跳转', desc: 'interrupt() 返回人类决策值，节点通过 Command(goto=...) 路由到执行或取消分支' }
]" />

对应的节点代码非常干净：

```python
from langgraph.types import interrupt, Command

def approval_node(state: CodingState):
    decision = interrupt({
        "question": "是否允许删除这些文件？",
        "files": state["files_touched"]
    })

    if decision["approved"]:
        return Command(goto="execute_delete")
    return Command(goto="cancel")
```

等到审批人在页面上点了同意，业务接口只需携带原来的 `thread_id` 触发一次恢复调用：

```python
graph.invoke(Command(resume={"approved": True}), config=config)
```

这里有一个底层细节特别值得记住：**恢复执行时，LangGraph 会从 `approval_node` 的开头重新跑一遍，只是这次执行到 `interrupt(...)` 时不再挂起，而是直接返回 `Command(resume=...)` 里传进来的 `{"approved": True}`**。正因如此，`interrupt()` 调用之前千万不要放不可重复执行的副作用代码，保持挂起前的逻辑纯且幂等，整套人工介入与断点续跑才能稳如磐石。

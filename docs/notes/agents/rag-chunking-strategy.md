---
title: RAG 长文档切片策略
sidebarTitle: RAG 长文档切片
---

# RAG 长文档切片策略

做 RAG 时，切片（Chunking）常被当成最不起眼的预处理步骤——写个脚本按 500 字硬切完事。但真把系统推上线，你会发现切片直接决定了整条链路的上限，因为它同时控制着三件事：**索引单元**（哪段文本被编码成向量）、**召回单元**（用户问题会撞上哪一块）以及**生成上下文**（最终塞给大模型的证据完不完整）。

这里藏着一对天然的矛盾：切得太小，向量语义高度聚焦、召回很准，但正文里满是“它”“上述流程”这类悬空指代，前因后果全断了；切得太大，上下文倒是完整，可 Embedding 模型把一整章混合主题压缩成一个固定维度向量后，局部细节会被严重稀释，召回结果看似“主题相关”，实际里面根本没答案。

## 把四种 Chunk 彻底解耦

工程上最容易踩的第一个坑，就是**用同一个 chunk 同时充当向量索引、召回命中、引用展示和最终生成上下文**。成熟的生产 RAG 会把这四种角色拆开：

| 角色 | 核心职责 | 常见尺寸 |
| --- | --- | --- |
| `embedding_chunk` | 编码成向量并参与粗召回，追求语义聚焦 | 200 ~ 800 tokens |
| `parent_chunk` | 命中子块后按 `parentId` 拉回的完整父级语境 | 800 ~ 2000 tokens |
| `display_chunk` | 前端高亮展示给用户的引用溯源片段 | 一段、一页或一节 |
| `prompt_context` | 经过去重、精排与预算裁剪后最终送入 LLM 的证据包 | 受窗口与输出预算约束 |

一句话概括核心原则：**小块负责精准召回，大块负责完整解释，元数据负责定位与过滤，Rerank 负责最终排序。**

## 粒度取舍与诊断信号

切片大小没有放之四海而皆准的标准值，它必须跟着文档结构、提问习惯、Embedding 模型上限和上下文预算一起联动。第一轮做基线实验时，可以按文档形态选起步参数：

| 文档类型 | 起步粒度 | 建议 Overlap | 推荐切分方式 |
| --- | --- | --- | --- |
| FAQ / 问答对 | 100 ~ 300 tokens | 0% ~ 10% | 一问一答独立成块，切忌强行合并 |
| 技术文档 | 300 ~ 700 tokens | 10% ~ 20% | 按标题、段落、列表递归切，保护代码块 |
| API 文档 | 200 ~ 500 tokens | 10% ~ 15% | 按 endpoint / `operationId` 切分 |
| 法律合同 | 600 ~ 1200 tokens | 10% ~ 25% | 按章/条/款切分 + 父子切片 |
| 论文 / 长报告 | 500 ~ 1200 tokens | 10% ~ 20% | 章节与段落级切片，图表独立摘要 |
| 对话记录 | 400 ~ 1000 tokens | 15% ~ 25% | 按主题或时间窗口切分 |
| 源代码 | 函数 / 类级 | 0% ~ 10% | 基于 AST 语法树切分，严禁拆散签名与注释 |
| 复杂表格 | 不按普通文本硬切 | 视行块而定 | 表格摘要块 + 带表头的行块 + 关键列 metadata |

跑完第一轮评测后，通过失败样本就能一眼判断粒度偏小还是偏大：
- **Chunk 太小的典型症状**：检索命中了正确位置（`Recall@K` 不低），但模型回答缺前因后果、`Faithfulness` 或完整性偏低，打开召回片段一看，满篇都是“该配置”“上述步骤”却找不到主语。此时需要增大块尺寸、给正文拼入标题路径，或改用父子切片与相邻块扩展。
- **Chunk 太大的典型症状**：`Context Precision` 偏低，topK 里全是泛泛而谈的综合介绍，模型回答绕圈子不直击要点。此时应该缩小 `child_chunk`、按更细的段落和列表重新切分，并上 Rerank 把直答片段顶到前面。

## 七种主流切片策略与底层机制

从最简单的基线到生产级进阶，工程里常用的切片方法可以分为七层：

1. **固定大小切片（Fixed-Size）**：严格按字符数或 Token 数滑动切分（如 `chunk_size=512`，`overlap=128`）。实现最简单、适合做基线对照，但它完全不懂语义边界——极易把“什么是缓存击穿”切在块 A，把“解决方式包括互斥锁和逻辑过期”切进块 B，导致用户问“缓存击穿怎么解决”时只召回丢了主语的块 B。
2. **递归字符切片（Recursive Splitting）**：以 LangChain 的 **`RecursiveCharacterTextSplitter`** 为代表，预先定义一组由粗到细的分隔符优先级（如 `"\n\n"` 段落 -> `"\n"` 换行 -> `"。"` / `"."` 句子 -> `" "` 空格 -> `""` 字符）。算法先尝试按大分隔符切，只有当某个片段仍超过 `chunk_size` 时，才递归降级到下一级分隔符，最大限度保住段落和句子完整性。
3. **结构化切片（Structure-Aware）**：顺着文档原生骨架切——Markdown 按 `# / ## / ###`，HTML 按 `h1 / section / article`，PDF 先用 Unstructured 这类解析器按版面 partition 成标题、段落、表格元素再组合，代码则用 Tree-sitter 解析 AST 按 `class -> method -> block` 切分。它的精髓不只是切得整齐，而是把 **`sectionPath`**（如 `["事务传播行为", "REQUIRES_NEW"]`）完整保留下来。
4. **语义切片（Semantic Splitting）**：以 LlamaIndex 的 **`SemanticSplitterNodeParser`** 为代表。先拆成句子，逐句计算相邻句子的 Embedding 余弦距离；当距离出现陡增波峰时，说明话题发生切换，就在该处断开。适合没有清晰标题的长散文、报告和论文，但入库阶段要额外跑大量 Embedding 推理，对短 FAQ 或代码性价比不高。
5. **父子切片（Parent-Child / Multi-Vector）**：生产环境最均衡的方案，对应 LangChain 的 **`ParentDocumentRetriever`** 与 **`MultiVectorRetriever`**。入库时把章节切成较大的 `parent_chunk`（1000 ~ 2000 tokens）存入 docstore，再把每个父块拆成多个小的 `child_chunk`（300 ~ 500 tokens）建向量索引；查询时用小块精准命中，按 `parent_id` 去重后把大块交还给 LLM。
6. **句子窗口切片（Sentence Window）**：以 LlamaIndex 的 **`SentenceWindowNodeParser`** 为代表。向量索引里只存单句或极短句组，同时在 metadata 里记录前后 N 句（或 `prevChunkId` / `nextChunkId`）。命中第 10 句时，查询层自动展开第 7 ~ 13 句喂给模型，适合精准事实问答库，注意多个相邻命中句子展开后要合并去重。
7. **Late Chunking（延迟切片）**：传统做法是“先切块 -> 再逐块编码”，每块编码时看不到上下文。Late Chunking 利用支持长上下文的 Embedding 模型（如 Jina Embeddings），**先让整篇文档一次性过 Transformer 编码器**，让每个 token 的隐藏状态都融合了全文语境（比如指代消解），**最后再在 token 向量序列上按 chunk 边界做均值池化（Mean Pooling）**。适合长文档且指代密集的高级检索场景。

在真实企业知识库里，往往不会一刀切只用某一种算法，而是借鉴 **Adaptive Chunking（自适应切片）** 思路按文档类型路由：FAQ 按问答对、Markdown 按标题、PDF 先做版面元素识别、表格走摘要+行块、代码走 AST、长报告走结构化父子切片。

## Overlap 与 Metadata：真正决定上限的细节

**Overlap（重叠窗口）** 用来兜住刚好跨边界的句子。比如 Azure AI Search 文档常以 512 tokens 配 128 tokens（约 25%）作为起点，多数技术文档从 10% ~ 20% 起步即可（叙事文本、对话或法律条款可放宽到 20% ~ 25%）。切忌把 overlap 拉得过大，否则不仅索引体积暴涨，还会导致高度重复的相邻块霸占整个 topK。

比起反复微调 overlap，**补全结构化 Metadata** 的收益往往高出一个量级。一个规范的入库 Chunk 至少应该携带这些字段：

```json
{
  "chunkId": "doc-001:0008",
  "docId": "doc-001",
  "sourceType": "markdown",
  "title": "RabbitMQ 死信队列",
  "sectionPath": ["RabbitMQ", "死信队列", "TTL + DLX"],
  "page": 3,
  "startOffset": 1820,
  "endOffset": 2460,
  "prevChunkId": "doc-001:0007",
  "nextChunkId": "doc-001:0009",
  "createdAt": "2026-06-07T12:00:00+08:00"
}
```

这些字段支撑着生产系统的所有关键能力：`sectionPath` 既能拼在正文开头（如 `[文档: RabbitMQ]\n[章节: 延迟队列 > TTL + DLX]`）解决“它”字指代丢失，又能用于章节过滤；`prevChunkId` / `nextChunkId` 支撑检索时的相邻扩展；`startOffset` / `endOffset` 和 `page` 用于前端精准高亮溯源；再加上**权限、部门、产品线和文档版本号**，才能在检索层挡住越权访问和旧版文档污染。

对于 **PDF 与表格** 这类最容易切坏的非结构化文档，千万别直接把纯文本抽出来按 500 字硬切（那会让页眉页脚混进正文、表格列对齐彻底崩坏）。PDF 必须先做版面解析剥离页眉页脚、识别表格边界；大表格则拆成“表格摘要 chunk（表名、列说明、统计范围，用于粗召回）”加“带完整表头的行块 chunk（按业务主键或时间段拆分）”。

## 查询扩展、预算联动与防 Lost in the Middle

切片策略从来不只是入库的事，查询时的上下文扩展和组装同样关键。标准的父子召回链路如下：

<NoteFlow :steps="[
  { title: '1. 宽口粗召回', desc: '用 Hybrid 或向量检索捞出 topK = 20 ~ 50 个 child_chunk' },
  { title: '2. 父块映射与去重', desc: '按 docId + parentId 去重，从 docstore 拉回对应 parent_chunk（或按 prev/next 做相邻扩展）' },
  { title: '3. Rerank 精排', desc: '对候选父块做深度相关性重排，压到 top 5 ~ 10' },
  { title: '4. 预算装包与防遗忘', desc: '合并同文档相邻块、按 token budget 保留 3 ~ 8 块，把最高相关证据放在 prompt 靠前位置' }
]" />

这里必须注意 **`chunk_size`、`topK` 和模型上下文窗口的联动计算**。假设模型窗口 16,000 tokens，扣掉 2,000 tokens 输出预算、1,000 tokens 系统指令和 1,000 tokens 安全余量，留给检索上下文的净预算只有 12,000 tokens——如果每个 `parent_chunk` 约 1,500 tokens，最终最多也就塞进 8 块。而且受 *Lost in the Middle* 效应影响（模型对长上下文开头和结尾的信息提取率远高于中间段），**召回阶段要宽（20 ~ 50），精排后塞给 LLM 的证据要窄（3 ~ 8）**，并且把最硬的证据排在靠前位置，相互依赖的片段紧挨着放。

## 父子切片的核心代码骨架与评测闭环

下面用一段精简的 Python 实现展示父子切片的入库构造过程，便于看清各个字段如何串联：

```python
from dataclasses import dataclass


@dataclass
class Chunk:
    chunk_id: str
    parent_id: str
    doc_id: str
    text: str
    metadata: dict


def recursive_token_split(text: str, max_tokens: int, overlap: int) -> list[str]:
    """示例按字符窗口演示步长逻辑；生产环境必须替换为 tiktoken 等真实 tokenizer。"""
    chunks = []
    start = 0
    step = max_tokens - overlap
    while start < len(text):
        chunks.append(text[start:start + max_tokens])
        start += step
    return chunks


def build_chunks(document: dict) -> tuple[list[Chunk], list[Chunk]]:
    parent_chunks, child_chunks = [], []

    for section_index, section in enumerate(document["sections"]):
        section_path = section["section_path"]
        parents = recursive_token_split(section["text"], max_tokens=1500, overlap=150)

        for parent_index, parent_text in enumerate(parents):
            parent_id = f"{document['doc_id']}:p:{section_index}:{parent_index}"
            parent_chunks.append(
                Chunk(
                    chunk_id=parent_id,
                    parent_id=parent_id,
                    doc_id=document["doc_id"],
                    text=parent_text,
                    metadata={
                        "title": document["title"],
                        "sectionPath": section_path,
                        "page": section.get("page"),
                        "type": "parent",
                    },
                )
            )

            child_texts = recursive_token_split(parent_text, max_tokens=400, overlap=60)
            for child_index, child_text in enumerate(child_texts):
                child_chunks.append(
                    Chunk(
                        chunk_id=f"{parent_id}:c:{child_index}",
                        parent_id=parent_id,
                        doc_id=document["doc_id"],
                        text=f"[章节: {' > '.join(section_path)}]\n{child_text}",
                        metadata={
                            "title": document["title"],
                            "sectionPath": section_path,
                            "page": section.get("page"),
                            "type": "child",
                        },
                    )
                )

    return parent_chunks, child_chunks
```

解释一下代码里的关键设计：`Chunk` 数据类用统一的 `parent_id` 把父子两层牢牢锚定；外层先遍历已经按标题解析好的 `document["sections"]`，保证切片不跨章节；生成 `child_chunks` 时特意把 `section_path` 拼到了 `text` 头部，让小块在单独编码成向量时依然带着完整的主题语境。真实上线时，只需把这里的 `recursive_token_split` 换成真实 tokenizer + 递归分隔符，并补上 `startOffset/endOffset`、`prev/next` 指针、内容 hash 去重以及权限与版本号 metadata。

调优切片参数时，千万别凭感觉猜，也别只改数字不看原文——**把每次召回的 `query`、`score`、`chunkId`、`sectionPath` 和 `text` 打出来肉眼看一遍**，80% 的问题（答案被切半、标题丢了、表格乱了、重复块占满 topK）一眼就能定位。更系统地做对比实验时，固定一套覆盖事实型、步骤型、比较型、约束型和跨段型的问题集（每条标好标准答案和 `goldChunks`），同时对比固定切片、递归切片、结构化父子切片和语义切片四组方案，在检索层看 `Recall@K`、`Precision@K`、`MRR`、`nDCG`、重复率与 Token 成本，在生成层看 `Answer Correctness`、`Faithfulness`、`Citation Accuracy` 和拒答准确率，最后把所有失败样本严格归入“证据没入库（解析/切片错）”“入库没召回（Embedding/Hybrid/Metadata 错）”“召回但上下文断（缺父子/相邻扩展）”“上下文有但答错（Rerank/Prompt/压缩错）”四类逐一销项。

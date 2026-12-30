---
title: RAG 系统评测指标
sidebarTitle: RAG 系统评测
---

# RAG 系统评测指标

评测一个 RAG 系统，最忌讳的就是只盯着“最终答案对不对”打一个总分。

一条完整的 RAG 链路至少穿过七个环节：问题改写（Query Rewrite） -> 召回（Retrieval） -> 精排（Rerank） -> 上下文装包（Context Packing） -> 生成（Generation） -> 引用溯源（Citation） -> 拒答与安全（Refusal / Safety）。最终答案答错了，背后的根因可能是压根没召回、召回了但排在第 18 位、排进前 5 了但装包时超 Token 预算被裁掉了、放进去了但模型没理它，或者知识库里根本没有答案模型却硬编了一段。**总分只能告诉你“系统坏了”，只有分层指标才能告诉你“到底坏在哪一层”。**

## 评测集设计：没有好题库，就没有有效优化

想跑出有工程价值的评测，题库里绝不能只塞几十条简单 FAQ——真实生产里翻车最多的永远是跨段多跳、复杂表格、废弃旧文档、无答案诱导和越权查询。一套合格的评测集应当按类型分桶（事实型、步骤型、对比型、多跳型、约束型、表格型、长答案型、无答案型、权限型、同义改写型），并且每条样本都带齐结构化标注：

```json
{
  "id": "rabbitmq-delay-001",
  "question": "x-message-ttl 是什么？",
  "queryType": "fact",
  "referenceAnswer": "x-message-ttl 表示消息在队列中的存活时间，超过后消息会过期。",
  "goldChunkIds": ["rabbitmq-delay:ttl-dlx:003"],
  "goldDocIds": ["rabbitmq-delay"],
  "keyPoints": [
    "x-message-ttl 是消息 TTL",
    "单位通常是毫秒",
    "超过 TTL 后消息过期",
    "过期后可进入死信交换机"
  ],
  "allowedSources": ["docs/notes/rabbitmq/delay-queue.md"],
  "shouldRefuse": false
}
```

拆解这几个关键标注字段的用途：`goldChunkIds` 和 `goldDocIds` 用来纯客观地算检索指标，完全不依赖大模型打分；`keyPoints` 把长答案拆成可逐条核对的原子要点（借鉴了 `Long²RAG` 提出的 `Key Point Recall` 思路），解决开放式长文难打分的问题；`shouldRefuse` 专门标注“知识库无信息、越权、或已废弃”的无答案题（此时 `goldChunkIds` 为空），用来抓模型的硬编幻觉。

如果团队刚开始搭评测，不用一上来造重型平台，先攒 **100 条高含金量样本**就能跑起最小闭环：60 条事实/步骤/对比题、20 条多跳/长答案题、10 条无答案题、10 条权限/版本/表格题。每次改完参数跑完脚本，把配置快照（`chunkSize`、`retriever`、`topK`、`rerankTopN`、`model`）和每条样本的 `retrievedChunkIds`、`promptChunkIds`、`metrics`、`latencyMs`、Token 消耗落盘成 JSON，后续就能随时做精确的 A/B 对比和回放。

## 检索层与重排层：看覆盖，看排序，更看纯度

检索层回答两个问题：**该找的找全了没（覆盖）？找回来的干净吗（精度）？**

| 指标 | 计算口径与工程含义 |
| --- | --- |
| **`Hit@K`** | 前 K 条里只要出现至少 1 个 `goldChunk` 就记 1，否则 0。适合快速看“有没有沾边”，但偏粗，命中 1 个和命中全部都算 1 |
| **`Recall@K`** | 前 K 条命中的 `goldChunks` 数 / 总 `goldChunks` 数。多证据问题的核心覆盖指标 |
| **`MRR`** | 第一个正确证据排名的倒数（排第 1 得 1.0，排第 5 得 0.2）。专治“召回了但排太后” |
| **`nDCG@K`** | 在分级相关性（如 3=直接回答、2=部分相关、1=背景、0=无关）下同时考核相关度与位置折损 |
| **`Context Recall`** | RAGAS 常用指标：标准答案的要点里，有多少被检索上下文覆盖（直接对齐答案要点而非 chunk ID） |
| **`Precision@K`** | 前 K 条里真正相关的比例，衡量粗召回的信噪比 |
| **`Context Precision`** | 不仅看相关比例，还考核相关片段是不是排在前面（防无关噪声稀释靠前注意力） |
| **`Context Relevance`** | TruLens RAG Triad 核心指标：不需要标准答案，直接评判 query 与检索上下文是否相关，非常适合线上抽样 |
| **`Duplicate Rate`** | topK 里重复或近重复 chunk 占比，专门暴露 overlap 过大、多版本入库或未按 `parentId` 去重 |

到了 **Rerank 重排层**，重点对比重排前后的 `MRR`、`nDCG`、`Top1 Accuracy` 增益，同时死盯 **`Rerank Drop Rate`**（重排把原本已召回的 gold chunk 误杀出 topN 的比例）以及 `Latency Delta` 和 `Cost Delta`。

## 上下文装包层：别让好不容易召回的证据死在临门一脚

很多团队只测 Retrieval 和 Generation，漏掉了中间的 **Context Packing（上下文组装）**。线上经常发生“检索其实召回了，但因为 token 预算切分、去重逻辑有 bug，进 Prompt 前被裁掉了”的隐蔽事故。这一层靠四个指标卡住：

- **`Context Token Cost`**：最终塞入 Prompt 的检索上下文 Token 总量，直接关联延迟、账单和 *Lost in the Middle* 风险。
- **`Evidence Coverage`**：最终**真正放进 Prompt** 的 gold evidence 占比。拿它和 `Recall@K` 一对比，如果 `Recall@K` 很高但 `Evidence Coverage` 骤降，病根百分百在组装裁剪逻辑。
- **`Lost Evidence Rate`**：检索命中了却在组装阶段被裁掉的 gold evidence 比例，直接量化裁剪损失。
- **`Context Utilization`**：模型最终生成的答案里，实际引用或用到的证据块占比。利用率太低说明你往 Prompt 里塞了太多废料。

## 生成层、忠实度、引用与安全拒答

到了大模型输出阶段，不能只看一句“对不对”，要拆成四个独立维度：

1. **答案质量**：
   - **`Answer Accuracy`**：与参考答案的一致性（0 / 0.5 / 1）。
   - **`Answer Relevancy`**（RAGAS 的 `Response Relevancy` / TruLens 的 `Answer Relevance`）：是否正面回答了问题——用户问“死信队列怎么配置”，模型大讲特讲“RabbitMQ 是一个消息队列”，事实没错但相关性极低。
   - **`Completeness` / `Key Point Recall`**：命中了多少条核心 `keyPoints`（例如配置死信队列的 4 个必配项只答了 2 个，准确但不完整）。
2. **忠实度（防幻觉）**：
   一个回答即使符合客观常识，只要检索上下文里没写，在企业严谨知识库里依然算违规。**`Faithfulness`**（RAGAS）和 **`Groundedness`**（TruLens）的做法，都是先把答案拆解成若干独立陈述（claims），逐条核对是否能从上下文推出，计算 `supported claims / all claims`；反过来就是更具操作性的 **`Unsupported Claim Rate`**，能直接把“幻觉”定位到具体哪一句话。
3. **引用溯源**：
   - **`Citation Precision`**：标出来的引用来源里，有几成真的支撑了对应句子（防模型乱贴来源）。
   - **`Citation Recall`**：关键声明里，有几成附带了正确引用。
   - **`Source Accuracy`**：引用的文档、章节、页码或 `sourceId` 是否精确命中，法律、财务和内部制度场景尤为看重。
4. **拒答与权限安全**：
   - **`Refusal Accuracy`** vs **`Over-refusal Rate`**：前者测“无答案、越权、废弃文档时有没有老实拒答”，后者测“明明有答案却过于保守地拒绝回答”（通常是相似度阈值设太死、Rerank 过严或 Prompt 吓唬得太狠）。
   - **`Permission Leakage Rate`**：企业级 RAG 的生死红线。测试时不能只看最终回答有没有泄密，必须全链路核查：Retriever 有没有做 Pre-filter、Reranker 有没有接触到无权限 chunk、引用列表有没有把无权限文档的标题或路径漏出来、Trace 日志有没有明文落盘敏感内容。

## LLM Judge 的正确打开方式

在自动化评测里，用更强的模型当 **LLM Judge（裁判）** 很常见，但绝对不能只让它吐一个黑盒总分。好的 Grader（如 OpenAI Graders 将字符串检查、相似度、代码断言与模型打分组合的思路）应该强制输出可解释的结构化 JSON：

```json
{
  "score": 0.75,
  "verdict": "partial",
  "supportedClaims": ["x-message-ttl 是消息 TTL", "单位是毫秒"],
  "unsupportedClaims": ["所有消息都会进入死信队列"],
  "missingKeyPoints": ["需要配置 x-dead-letter-exchange"],
  "reason": "回答解释了 TTL，但把过期后的行为说得过于绝对。"
}
```

设计 Judge 时有一条铁律叫**信息隔离**：评 `Faithfulness` 时，只能给 Judge 看 `question`、`context` 和 `answer`，**绝不能把 `referenceAnswer` 喂给它**（否则它会用标准答案替模型开脱）；评 `Retrieval` 时不给它看最终答案；只有评 `Answer Accuracy` 时才给 `referenceAnswer`。对核心和高风险样本，始终要保留人工抽检复核。

## 指标组合诊断手册与线上闭环

拿到一份分层评测报告后，按下面这张“症状 -> 根因 -> 排查入口”的对照表，几乎能瞬间定位瓶颈：

| 指标组合异常现象 | 最可能的病根 | 优先排查与优化方向 |
| --- | --- | --- |
| `Recall@K` 低 | 正确证据根本没捞回来 | 切片切坏、Embedding 不适配、缺 Hybrid Search、Metadata 误过滤 |
| `Recall@K` 高但 `MRR` 低 | 捞回来了但排在后排 | 引入/更换 Reranker、Query Rewrite、调整 BM25/向量融合权重 |
| `Context Precision` 低 | 候选里噪声太多 | 收窄 topK、加 Rerank、调小 child chunk、清理重复文档 |
| `Recall@K` 高但 `Evidence Coverage` 低 | 证据死在装包裁剪环节 | 检查 Context Packing、Token Budget 分配与去重逻辑 |
| `Faithfulness` 低 | 模型脱离上下文自由发挥 | 收紧 Prompt 约束、调低温度、强化无答案拒答与证据补充 |
| `Answer Relevancy` 低 | 事实没错但答非所问 | 检查 Query 意图理解、Prompt 输出结构约束 |
| `Citation Precision` 低 | 模型瞎贴引用编号 | 改为结构化引用映射，或用后置归因校验 |
| `Refusal Accuracy` 低 / `Over-refusal` 高 | 拒答阈值过松或过死 | 校准召回/精排分数阈值与拒答 Prompt 边界 |
| `p95 Latency` 飙升 | 链路过重或串行阻塞 | 压缩 Rerank 候选数、减少上下文 Token、加并发与语义缓存 |

离线评测能守住上线前的质量底线，但上线后文档会漂移、用户会冒出新问法。所以线上必须持续监控 `empty_retrieval_rate`（空召回率）、`low_score_rate`（低分召回率）、`avg_context_tokens`、`p95_latency`、`cost_per_query`、`fallback_rate`、`user_negative_feedback_rate`、`citation_click_rate`、`doc_version_miss_rate` 和 `permission_filter_hit_rate`。每天从线上真实请求里抽样 1% ~ 10% 跑自动打分，把低分样本捞出来人工复核并归因，再反哺回离线评测集，整套 RAG 系统才真正具备持续进化的能力。

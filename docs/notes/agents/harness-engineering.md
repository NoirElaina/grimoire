---
title: Harness Engineering
sidebarTitle: Harness Engineering
---

# Harness Engineering

做一个 Agent 应用时，最常见的死胡同是：Agent 总是犯错 -> 拼命改 Prompt -> 改了十遍依然照犯不误。

问题往往根本不在模型不够努力，也不在 Prompt 措辞不够优雅，而在于 **Prompt 外面那层包住 Agent 的工程系统没搭好**。这层系统叫做 **Harness（运行支架）**。三个概念的分工非常清晰：

- **Prompt Engineering**：关注“怎么提问与下指令”。
- **Context Engineering**：关注“每一轮喂给模型什么上下文”。
- **Harness Engineering**：关注“整套系统怎么约束、执行、隔离、验证并持续改进 Agent 的行为”。

没有 Harness 时，让 Agent 给 Java 项目加一个登录功能，它可能拿着过时的目录缓存新写一个和已有 `AuthController` 冲突的类，顺手执行 `npm install jsonwebtoken`，改完三个无关文件没跑测试和构建就自信宣布“已完成”。这里每一步翻车，对应缺失的都不是智商，而是**上下文新鲜度、工具权限边界、文件修改白名单和完成门禁**。

## Harness 的整体架构与五大核心模块

Harness 不是某个单一框架，而是一条把用户任务安全护送到验收落地的工程管线：

<NoteFlow :steps="[
  { title: '1. Context（上下文供给）', desc: '按任务实时拉取项目规则（AGENTS.md）、核心源码、Git 历史与 RAG 文档，加来源标记并按预算裁剪。' },
  { title: '2. Control（控制与约束）', desc: '把 Prompt 里的“软建议”变成程序机械执行的“硬门禁”：路径白名单、工具白名单、审批点、最大轮数与 Token 预算。' },
  { title: '3. Tools（工具与能力）', desc: '按任务类型动态暴露最小工具集，为每个工具钉死输入 Schema、输出协议、超时、权限与审计日志。' },
  { title: '4. Runtime（执行与恢复）', desc: '提供 Docker / Git Worktree 沙箱隔离、网络域名白名单、命令超时强杀、Checkpoint 状态快照与一键回滚。' },
  { title: '5. Evaluation（评测与反馈回流）', desc: '贯穿 before / during / after 三阶段门禁，记录全链路 Trace，把每一次线上或开发失败沉淀为新的系统规则。' }
]" />

### 1. Context：给相关、最新、可信、不过量的信息

上下文最怕两种极端：一种是**缺关键信息**（没给 `RedisConfig.java`，Agent 自己猜项目用 Jedis，结果和实际的 Lettuce 冲突编译报错）；另一种是**塞进全量噪声**（把 3000 个文件一股脑塞进窗口，模型抓不住重点去改了无关文件）。

合格的 Context Pipeline 在收到“给商品详情接口加 Redis 缓存”时，会实时从磁盘读取项目规则 `AGENTS.md`、与商品相关的 `ProductController` / `ProductService` / `RedisConfig` / `application.yml`、最近修改该模块的 `git log`，再叠加 RAG 检索出的团队缓存规范，每一段都打上 `[项目规则]`、`[当前代码]`、`[团队规范]` 的 **Source Tag**（防止模型把低置信度的检索片段当成铁律），超出 Token 预算时严格按 **项目规则 > 当前代码 > 历史决策 > RAG 检索** 的优先级压缩裁剪，同时用 Context Firewall 隔离外部低信任输入。

### 2. Control：把“请不要”变成“做不到”

Control 层只有一条铁律：**真正可靠的约束必须由代码机械强制执行，绝不能只靠在 Prompt 里客气地写一句“请不要修改无关文件”**。

- **文件修改范围**：程序校验路径白名单（如只允许写 `src/main/java/com/example/product/`），越界直接返回 `permission denied`。
- **高风险动作分级**：`write_file` 自动放行；`git commit`、`npm install` 必须挂起等待人工审批；`rm` 或 `git push` 直接从工具列表里剔除。
- **防死循环与防烧钱**：硬编码最大轮数（如 15 轮）与 Token 上限（如 100k），触顶即强制熔断停止。
- **依赖与规范扫描**：任务提交前自动比对 `pom.xml` diff，发现未经允许引入的新依赖直接报错打回。

### 3. Tools：按任务动态暴露最小工具集

工具不是越多越好。一股脑塞给模型 30 个工具，不仅白白消耗系统提示词 Token，还会大幅拉高模型选错工具的概率，甚至让一个宽泛查询吐出 5000 行垃圾输出撑爆上下文。

每个工具都应该有清晰的工程契约（名称、描述、严格 JSON Schema 入参、结构化出参、明确错误码、超时时间、重试策略、只读/写权限级别与审计日志），并**按任务类型动态暴露**：代码审查任务只暴露 `read_file`、`search_code`、`grep`、`git_diff`；修 Bug 任务再开放 `write_file` 和 `run_tests`；文档写作任务开放 `web_search` 但绝不给 `shell` 和 `delete_file`。

### 4. Runtime：沙箱隔离、超时强杀与 Checkpoint 回滚

模型一旦拥有执行命令和改文件的能力，没有受控运行时就是裸奔——测试里一句 `System.exit(0)` 就能把宿主机 Agent 进程带崩，一条死循环 `mvn test` 能把会话挂死半小时，改乱五个文件没有快照连回滚都费劲。

生产级 Runtime 通常由五道防线构成：
- **环境隔离**：放在 Docker 容器（只读挂载源码 + 写入落到独立 `git worktree`）里运行，改坏直接丢弃 worktree，丝毫不污染主分支。
- **文件与网络边界**：封禁 `.git`、`~/.ssh`、`/etc` 等敏感路径；网络只放行 Maven Central、npm registry 等白名单域名。
- **三级超时控制**：单条命令超时（如 120s 自动 `kill`）、单任务超时（如 30 分钟）、整个 Session 超时（如 2 小时）。
- **Checkpoint 断点恢复**：每个 Task 开始前将 `messages`、`tool_results`、`run_state`、`completed_tasks` 序列化持久化，中途失败从最近检查点续跑，不必推倒重来。

### 5. Evaluation：三阶段门禁与失败回流

不要等 Agent 宣布“搞定了”才顺手看一眼，Evaluation 必须嵌入执行全周期：

- **Before（开跑前）**：检查 `AGENTS.md` 是否已加载、关键上下文是否齐全、依赖的 DB/Redis 是否就绪。
- **During（运行中）**：实时监控工具参数合理性、Token 消耗速率、写路径是否在白名单内，以及**循环检测**（同一个工具连续以相同参数调用 5 次立刻中断）。
- **After（完成门禁）**：在允许标记 `completed` 之前，强制跑过编译构建（`mvn clean package` / `pnpm docs:build`）、单测、Lint、类型检查、依赖变更扫描，以及 Spec 里的每一条验收标准。

## Harness 与 SDD 的协作关系及实战案例

SDD 提供的 `Spec / Plan / Tasks / 验收标准` 正是 Harness 里 **Context 与 Control** 的核心输入；而 Harness 负责把这些规范塞进管线、用工具执行任务、在沙箱中运行、用验收标准卡住完成门禁、留存 Trace 并驱动反馈迭代。

以一个**技术文档写作 Agent** 为例，一套完整的 Harness 会这样配置：Context 层实时读取 `docs/` 目录结构、最近 3 篇笔记风格、`AGENTS.md` 写作规范、项目源码与 VitePress 侧边栏配置；Control 层把写入权限死锁在 `docs/notes/redis/`（禁止改动 `config.ts` 和执行 `git commit/push`），最大轮数 20 轮并拦截模板化禁用词；Tools 层只暴露 `read_file`、`write_file`、`search_code`、`grep`、`web_search` 和仅限 `pnpm docs:build` 的命令工具；Runtime 层在修改前自动做 `git stash` 快照并设 120 秒构建超时；Evaluation 层在写完后强制校验构建通过、内容非空且无残留 `TODO` 占位符。

## 核心进化法则：把每一次失败变成系统规则

Harness Engineering 最精髓的工程习惯是：**Agent 每犯一次错，不要只会骂模型或往 Prompt 里加一句废话，而是问“哪个 Harness 模块没拦住它”，并把防线写进代码**。

| Agent 犯的错 | 无效的“改 Prompt”做法 | 有效的“改 Harness”做法 |
| --- | --- | --- |
| 改完代码忘跑构建 | 写一句“请记得跑构建” | 在完成门禁（Completion Gate）里强制执行构建，不过不准结束 |
| 误删项目文件 | 写一句“请不要删文件” | `write_file` 加路径白名单，直接移除 `delete_file` 工具 |
| 文档出现模板空话 | 写一句“请不要写空话” | 在内容检查器里增加禁用词扫描，命中即打回 |
| 工具陷入无限循环 | 写一句“请不要重复调用” | Runtime 加 `maxToolRounds` 与重复调用检测器，连续 5 次相同调用自动熔断 |
| 引用过期技术文档 | 写一句“请用最新资料” | RAG 索引加版本号与更新时间元数据，过滤过期片段 |
| 顺手改动无关文件 | 写一句“只改相关文件” | 写入层强制校验路径范围，越界直接拒绝 |
| 改完实体忘跑迁移 | 写一句“请跑 Flyway” | Completion Gate 自动检查 `flyway_schema_history` |

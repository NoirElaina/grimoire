---
title: SDD 规范驱动开发
sidebarTitle: SDD 规范驱动开发
---

# SDD 规范驱动开发

用 AI Coding Agent 写业务代码时，最让人头疼的往往不是“它写不出来”，而是“它写得飞快，跑起来也像那么回事，但仔细一看全是坑”。你只说一句“帮我实现用户登录”，它几秒钟就能给你生成 `User`、`LoginController`，密码随手用 MD5 甚至明文比对，Token 随便拼个 UUID 还不做吊销，没有失败锁定、没有统一错误码、更没有验收测试。

问题不在 Agent 笨，而在输入信息严重缺失。**SDD（Spec-Driven Development，规范驱动开发）**解决的就是这件事：**在动一行代码之前，先把需求边界、业务规则、技术方案、任务清单和可测试验收标准写成结构化规范（Spec），让 Agent 照着契约严格执行，最后用自动化测试和逐条比对来证明实现与规范一致**。

## SDD 六阶段工程闭环

<NoteFlow :steps="[
  { title: '1. Spec（做什么）', desc: '只聚焦用户目标、功能范围、非目标、业务规则、异常错误码与可测试验收标准，不纠缠代码实现细节。' },
  { title: '2. Plan（怎么做）', desc: '把技术栈、目录分层、数据流、表结构、Redis Key/TTL、API 契约、事务边界和关键技术选型决策全部拍板。' },
  { title: '3. Tasks（分几步）', desc: '把 Plan 拆成颗粒度适中的原子任务，每个任务写明改动文件、前置依赖、验证命令与完成标准。' },
  { title: '4. Implement（逐个落地）', desc: 'Agent 严格按任务顺序执行，完成一个就立刻跑对应验证，不通过就地修复，绝不带着 Bug 跳下一步。' },
  { title: '5. Verify（自动化验证）', desc: '跑通覆盖所有验收标准的单测、编译构建、Lint、Flyway 迁移和安全检查，证明不是“看起来能跑”。' },
  { title: '6. Review（对照 Spec 审计）', desc: '拿实现逐条核对 Spec：必须做的是否齐全、非目标是否没偷做、异常路径是否都兜住、有没有多出未声明接口。' }
]" />

### Spec 与 Plan 分别要写到多细才管用

以“手机号 + 密码登录”为例，只写“实现用户登录功能”根本不叫 Spec。一份能让 Agent 不乱猜的 **Spec** 至少要写清：登录方式（手机号 + 密码）、密码强度（至少 8 位含字母数字）、Token 有效期（2 小时，过期前 30 分钟可刷新）、防爆破策略（同一手机号 5 分钟内失败 3 次锁定 15 分钟）、精确错误码（`40001` 手机号格式错、`40002` 密码错、`40003` 账号锁定、`40004` 账号不存在），以及逐条可转成单测的验收条件（例如“连续 3 次错密码返回 `40003`”、“Token 过期后请求返回 `401`”）。

紧接着 **Plan** 把“怎么落地”的所有分歧点一次性钉死，杜绝 Agent 自由发挥：

- **技术栈与分层**：Spring Boot 3 + MyBatis-Plus + MySQL + Redis；明确每个目录放哪些类（`AuthController`、`LoginService`、`TokenService`、`UserMapper`、`User`、`LoginRequest/Response`、`SecurityConfig`、`RedisConfig`）。
- **表结构与 Redis Key**：`t_user` 明确 `phone` 唯一索引、`password_hash`、`status`、`fail_count`、`lock_until`；Redis 明确 `login:fail:{phone}`（TTL 5 分钟）、`login:lock:{phone}`（TTL 15 分钟）、`auth:token:{token}`（TTL 2 小时，登出主动删除）。
- **接口与关键决策**：列出 `/api/auth/login`、`/refresh`、`/logout` 的请求响应与鉴权头；写死关键取舍——密码必须用 BCrypt 而不用 MD5、Token 吊销靠 Redis 黑名单、失败计数放 Redis 避免高频写 MySQL、登录本身不开数据库事务（审计日志放提交后异步写）。

然后拆成 **Tasks**：比如 `Task 1` 写 `V1__init_user.sql`（验证方式为启动应用核对 `flyway_schema_history`），`Task 2` 写 `LoginService`（依赖 Task 1，验证方式为单测全绿覆盖全部 5 条验收标准）。如果执行中途发现 Plan 里某条决策不合理，**必须停下来先更新 Plan 再改代码**，绝不允许 Agent 悄悄偏离方案导致文档和代码分家。

### Verify 与 Review：守住验收和防范围蔓延

Verify 阶段不仅看代码编译过没过（`mvn clean package`），更要核对单测是否一一对应 Spec 里的每条验收用例、Lint 和 Flyway 迁移是否干净、密码是否确定经过 BCrypt 加密且日志未打印明文密码。

Review 阶段则要拿着 Spec 反向审查代码：一是查功能清单有没有漏项，二是查“暂不实现”的非目标有没有被 Agent 偷偷塞进来（比如 Spec 明确不做短信验证码，代码里却冒出一个 `/api/auth/sms-code`），三是查所有错误码和边界异常是否真实生效。发现偏离 Spec 回退修复实现；发现 Spec 本身考虑不周，先更新 Spec 再改实现。

## 两个代表工具：Spec Kit 与 OpenSpec

工程里落地 SDD 目前有两种典型工具路线：

- **GitHub Spec Kit**：把单个功能从想法到落地的流程固定成标准化流水线（`Spec -> Plan -> Tasks -> Implement`），通过 Markdown 规范产物与脚手架接入主流 AI Coding Agent。非常适合新功能开发、大需求拆解和减少随意 Vibe Coding；但不适合改一行小 Bug 或没人愿意审规范的草台项目。
- **OpenSpec**：强调的不是单次功能流水线，而是把整个系统的能力边界、设计约束和变更提案维护成一份**持续演进的活文档（Living Spec）**。比如电商系统里长期写明“当前不支持退款、不支持多仓发货、金额一律用 `DECIMAL`、写操作必须带幂等键”。要加退款功能时，先在 OpenSpec 里提变更提案评估受影响模块和表结构，通过后再进入实现。

| 对比维度 | Spec Kit | OpenSpec |
| --- | --- | --- |
| 核心定位 | 单个 Feature 从想法到实现的阶段化流水线 | 整个系统的长期事实源与活文档 |
| 关键产物 | `spec`、`plan`、`tasks`、实现与验证记录 | Living Spec、变更提案、全局架构约束 |
| 适用场景 | 新功能迭代、AI Coding 标准化流水线 | 长期维护的中大型系统、跨人/跨 Agent 守住架构一致性 |
| 常见风险 | 沦为流于形式的模板，没人真正审查 | 活文档体积膨胀，长期维护成本变高 |

两者完全可以组合使用：**OpenSpec 保存系统当前事实与全局边界 -> Spec Kit 为每次新需求生成本次的 `spec / plan / tasks` -> 功能验收上线后再把最新系统事实回写回 OpenSpec**。

## SDD 不是笨重的瀑布模型，而是短周期契约

很多人听到“先写规范再写代码”就以为回到了传统瀑布模型。两者的本质区别在于**周期与粒度**：瀑布是花几个月写完几百页大文档再开发；而 SDD 是一次只针对一个可独立验收的小 Feature，花 30 分钟定 Spec、20 分钟定 Plan、10 分钟拆 Tasks，实现一个小阶段、跑测试、立刻回写规范。

对人类来说文档容易沦为负担，但**对 AI Agent 来说，Spec 就是最高质量的结构化上下文**——它直接锁死了需求范围、非目标、技术栈、目录结构、数据模型、接口契约、安全边界和验收标准。

实践中要警惕五种最容易让 SDD 失效的模式：**Spec 太空**（一句话需求等于没写）、**Spec 太大**（试图一张文档包圆整个系统，Agent 根本吞不下）、**Spec 不更新**（代码变了规范没变，下次 Agent 读旧规范直接改回旧逻辑）、**没有可测验收标准**（把“稳定可靠”当标准导致无法判定完成），以及**漏写非目标**（放任 Agent 顺手扩张需求）。

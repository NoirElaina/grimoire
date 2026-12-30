---
title: Git 总览
sidebarTitle: 专题首页
---

# Git 协作与底层模型

平时写代码，Git 好像来来回回就那么几个命令：`add`、`commit`、`pull`、`push`。但真到了合并功能分支、清理旧分支、处理冲突，或者不小心把 `main` 搞分叉的时候，只靠背命令很容易手忙脚乱。

这个专题不按百科词条硬背参数，而是从**四层数据模型与有向无环图（DAG）**讲起，直接落到日常工程里最容易踩坑的四件事：基础心智、命令安全边界、功能分支标准合流，以及合并前后的双门禁验证。

## 篇目导览

| 篇目 | 核心内容与重点 |
| :--- | :--- |
| [Git 入门](/notes/git/getting-started) | 工作区、暂存区、本地对象库与远端跟踪引用的流转；`.git/` 目录解剖、`blob`/`tree`/`commit`/`tag` 四大对象、分支指针、`HEAD` 与游离头指针、`.gitignore` 机制 |
| [Git 基础命令](/notes/git/basic-commands) | 按观察、暂存、撤销、分支、封存、远端同步分组的高频命令；`status` 两列状态码、`diff` 五种视角、`reset` 三档与 `reflog` 救命、`stash` 原理、`--force-with-lease` 护栏 |
| [功能分支合并流程](/notes/git/feature-merge-workflow) | 从确认干净现场、功能分支自检、`fetch`、`pull --ff-only`、`merge --no-ff` 到合后复检、空白检查与推送的 9 步标准合流线，含分叉与冲突处置 |
| [合并策略：`--no-ff` 与 `-s ours`](/notes/git/merge-strategies) | 真实合代码与“只补血缘记录”的本质区别，拆清 `-s ours`、`-X ours` 与 `checkout --ours` 三组同名参数，以及动用 `-s ours` 前的双道检查 |
| [判断分支是否已经合并](/notes/git/branch-merged-check) | 用 `branch --no-merged` 查 DAG 祖先血缘，用 `cherry -v` 算 Patch-ID 判内容等价，以及 `..` 与 `...` 在 `log` 和 `diff` 里的语义差异 |
| [合并前后的验证清单](/notes/git/merge-verification) | 合并前与合并后为什么要验证两次、多技术栈验证命令、推送前 `reset --hard` 与推送后 `revert -m 1` 回滚，以及 revert 后二次合并丢代码的经典陷阱 |

## 推荐阅读顺序

1. 对 Git 底层模型还停留在“背命令”阶段，先读 [Git 入门](/notes/git/getting-started)，再把 [Git 基础命令](/notes/git/basic-commands) 当成场景手册对照。
2. 日常开发最常跑的是 [功能分支合并流程](/notes/git/feature-merge-workflow)，建议把整条 9 步链路练成习惯。
3. 遇到老分支清理或主线历史管理时，连着看 [合并策略](/notes/git/merge-strategies) 和 [判断分支是否已经合并](/notes/git/branch-merged-check)。
4. [合并前后的验证清单](/notes/git/merge-verification) 可以直接挂进日常合流节奏，合并前、合并后各过一遍。

## 先记住两条核心主线

日常个人提交，始终围绕数据在四层区域里的单向推进：

<NoteFlow :steps="[
  { title: '个人提交主线', desc: '工作区 ──(git add)──► 暂存区 (.git/index) ──(git commit)──► 本地仓库 (.git/objects) ──(git push)──► 远端仓库 (origin)' },
  { title: '功能分支合流主线', desc: '确认现场干净 → 功能分支自检 → fetch 远端 → 切回 main → pull --ff-only → merge --no-ff → main 复检 → diff --check → push main' }
]" />

对应的最小命令链：

```bash
git status --short --branch
git branch --show-current
git log --oneline --decorate -n 8

git checkout main
git pull --ff-only origin main
git merge --no-ff feature-branch -m "中文合并说明"

npm run build
git diff --check
git push origin main
```

## 三条不可妥协的工程红线

::: warning 合并前先验证功能分支
不要把一个自己都没编译跑通的分支合进 `main`。合并前验证回答的是“功能分支自己是不是好的”；带着问题合进去，后面根本分不清故障来自业务代码还是合并过程。
:::

::: tip 合并后再验证 main
功能分支自己能跑，不代表合进 `main` 后整体还能跑。两边可能各自改了接口签名、依赖版本或配置，文本合并零冲突但构建或运行直接报错，所以合完必须再验一次。
:::

::: danger `-s ours` 绝不能拿来解决冲突
`git merge -s ours` 的意思是：**保留当前分支全部文件，完全丢弃对方分支改动，只在提交图里把对方记录成“已合并”**。只有在通过 `git cherry -v` 和人工 `diff` 确认对方有效改动已经等价进入 `main` 之后，才能用它补齐历史血缘；否则就是在假装合并、悄悄丢功能。
:::

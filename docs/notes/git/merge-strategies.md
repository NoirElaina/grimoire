---
title: Git 合并策略
sidebarTitle: 合并策略
---

# Git 合并策略：`--no-ff` 与 `-s ours` 深度对照

同样是敲 `git merge`，加上 `--no-ff` 和加上 `-s ours`，底层干的是性质完全不同的两件事：

- **`git merge --no-ff`**：**真实合并代码**，同时禁止快进，强制留下双父节点的 merge commit 保留功能边界。
- **`git merge -s ours`**：**不拿对方任何文件改动**，目录树（`tree`）100% 沿用当前分支，只在提交图里强行补一条“对方分支已被吸收”的父子边。

## 1. `--no-ff` 在提交图上改变了什么

假设从 `B` 切出功能分支 `feat/story-elements-ai`，提交了 `C` 和 `D`，期间 `main` 没有动过。

如果不加 `--no-ff`，Git 发现 `main` 是 `D` 的直接祖先，就会执行 **Fast-Forward（快进）**——直接把 `main` 指针挪到 `D`，不产生新 commit：

```text
默认快进（Fast-Forward）：
A --- B --- C --- D  (main, feat/story-elements-ai)
```

历史变成一条直线，过两周再翻日志，完全看不出 `C` 和 `D` 当初属于同一个功能分支。

加上 `--no-ff` 后：

```bash
git merge --no-ff feat/story-elements-ai -m "合并 AI 剧本 YAML 生成与预览功能"
```

提交图保留了完整的分支合并气泡：

```text
非快进合并（--no-ff）：
A --- B ----------- M  (main)
       \           /
        C ------- D    (feat/story-elements-ai)
```

这个多出来的 merge commit `M` 有两个父指针（第一父 `B`，第二父 `D`），带来四点实打实的工程价值：

- **业务边界清晰**：执行 `git log --first-parent main` 只看主线视角时，每个完整功能就是一条干净的中文合并说明。
- **整块回滚省心**：功能上线后如果出严重事故，直接对 `M` 执行一次 `git revert -m 1 M` 就能把 `C`、`D` 打包撤掉，不用逐个翻找 commit。
- **不改变最终代码内容**：`--no-ff` 改变的只是 DAG 历史拓扑，合并后的文件快照与普通合并完全一致。
- **适合多人协作审计**：能够清楚还原每个功能是在哪个时间点合入主线的。

什么时候**不**适合 `--no-ff`？如果团队规范明确要求主线保持完全线性历史（所有 PR 统一走 `rebase` 或 `squash merge`），或者只是顺手改了一个错别字的单个微小提交，就没必要强留分支气泡。

## 2. `-s ours` 的底层机制与三组同名参数辨析

先看真实命令：

```bash
git merge -s ours --no-ff origin/chore/setup-shadcn-tailwind -m "记录合并 shadcn-vue 与工作台界面分支"
```

在 Git 底层，合并引擎支持多种**策略（Strategy，由 `-s` 指定）**——现代默认策略是 `ort`（取代了旧版 `recursive`，负责标准三方合并），此外还有多分支合并 `octopus`、子目录合并 `subtree`，以及这里的 `ours`。

指定 `-s ours` 时，Git 根本不跑三方文件合并，也不管对方分支改了哪些文件：它直接构造一个新的 commit `M`，把 `parent 1` 设为当前 `main`、`parent 2` 设为对方分支，然后让 `M` 的根 `tree` 哈希**直接指向当前 `main` 的根 `tree`**。

之所以常把 `-s ours` 和 `--no-ff` 一起写，是因为我们的目的本来就是“在历史图里落下一条合并记录”，加 `--no-ff` 能确保在任何拓扑下都显式生成这个双父 merge commit。

### 拆穿最危险的同名混淆：`-s ours` vs `-X ours` vs `--ours`

三方合并发生冲突暂停时，Git 的暂存区（`.git/index`）会为每个冲突文件同时保留三个阶段：`stage 1` 是共同祖先（base），`stage 2` 是当前分支（ours），`stage 3` 是对方分支（theirs）。下面三条命令都带着 `ours`，效果却天差地别：

| 命令 | 参数类型 | 作用范围 | 真实行为 |
| :--- | :--- | :--- | :--- |
| `git merge -s ours <branch>` | 合并**策略**（strategy） | 整个分支的所有文件 | **完全无视对方分支**，哪怕对方改了与当前分支毫不冲突的新文件也全部丢弃 |
| `git merge -X ours <branch>` | 策略**选项**（strategy option） | 仅限发生冲突的代码块 | 没冲突的文件照常合并进来；只在出现冲突的代码块里自动选用当前分支版本 |
| `git checkout --ours <file>` | 单文件索引检出 | 单个冲突文件 | 冲突暂停时，把暂存区 `stage 2`（当前分支版本）写回工作区覆盖该文件 |

## 3. `-s ours` 唯一安全的使用场景与双道前置检查

什么时候才轮得到 `-s ours`？典型场景是清理历史旧分支的 `--no-merged` 误报：

你运行 `git branch -r --no-merged main`，发现 `origin/chore/setup-shadcn-tailwind` 和 `origin/feat/workspace-ui` 还列在“未合并”清单里。但当初这些分支的代码是通过 `cherry-pick`、重新提交或其它分支等价合入 `main` 的，只是 Git 提交图里没有连上父子边。此时用 `-s ours --no-ff` 的目的不是合代码，而是**补齐历史血缘，消除 `--no-merged` 误报**。

::: danger 动用 `-s ours` 之前，必须完成两道硬核对
绝对不能拍脑袋觉得“这个旧分支看着不重要，直接 `merge -s ours` 吧”。如果对方分支还有没进 `main` 的有效功能，`-s ours` 会把功能彻底丢掉，还让 Git 以为它已经合过了，事后极难察觉。

**检查一：用 `git cherry -v` 验证补丁是否全部等价进入 `main`**
```bash
git cherry -v main origin/chore/setup-shadcn-tailwind
git cherry -v main origin/feat/workspace-ui
```
- 行首全是 **`-`**：说明这些提交的补丁内容已经等价存在于 `main`。
- 只要出现任何一个 **`+`**：说明仍有补丁没进入 `main`，**严禁执行 `-s ours`**。

**检查二：人工复核提交日志与三点 diff**
```bash
git log --oneline --decorate main..origin/旧分支
git diff main...origin/旧分支
```
人工确认没有遗漏的有效代码、配置文件或静态资源后，才执行：
```bash
git merge -s ours --no-ff origin/chore/setup-shadcn-tailwind -m "记录合并 shadcn-vue 与工作台界面分支"
git merge -s ours --no-ff origin/feat/workspace-ui -m "记录合并工作台界面修复分支"
```
:::

## 4. 决策表与常见误区

| 场景 | 正确选择 |
| :--- | :--- |
| 正常功能分支开发完，要合进 `main` | `git merge --no-ff feature-branch -m "中文说明"` |
| 功能分支只有单次小提交，且团队要求线性历史 | 按团队规范走 `rebase` 或 `squash merge` |
| 旧分支在 `--no-merged` 中显示未合并，且 `cherry -v` 全为 `-`、人工 diff 无遗漏 | `git merge -s ours --no-ff origin/old-branch -m "记录合并..."` |
| 旧分支在 `cherry -v` 中出现 `+` | 严禁 `-s ours`，先看 diff 判断是正常合并、cherry-pick 还是废弃 |
| 合并冲突中只想某一个文件保留当前分支版本 | 冲突解决里的 `git checkout --ours <file>`，绝不是 `merge -s ours` |

四条反直觉误区务必记牢：`-s ours` 不是万能冲突解法（它会丢掉整个对方分支）；`--no-ff` 不会改变代码内容；`-s ours` 之后对方代码**不会**进来；看到 `--no-merged` 绝不能不查 `cherry -v` 就直接硬合。

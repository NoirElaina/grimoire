---
title: 判断分支是否已经合并
sidebarTitle: 分支合并判断
---

# 判断分支是否已经合并：DAG 血缘与 Patch-ID 双视角

整理旧仓库时经常遇到一件很困惑的事：跑一条 `git branch -r --no-merged main`，终端吐出一串明明早就上线了的老分支：

```text
origin/chore/setup-shadcn-tailwind
origin/feat/workspace-ui
```

直觉会以为“糟了，这些分支的代码漏合进 `main` 了”。其实不一定。Git 判断一个分支“合没合并”，存在**两套完全不同的标尺**——只看其中一把尺子，很容易误判：

| 维度 | 核心命令 | 底层原理 | 局限与盲区 |
| :--- | :--- | :--- | :--- |
| **血缘视角** | `git branch -r --no-merged main` | 查提交图（DAG）祖先可达性，底层等价 `git merge-base --is-ancestor <branch> main` | 只要当初走过 `cherry-pick`、`squash merge`、`rebase` 或人工重提交，commit SHA-1 变了、父指针没连上，就会一直误报“未合并” |
| **补丁视角** | `git cherry -v main <branch>` | 撇开 commit ID，把每个提交的 diff 归一化（去掉行号、空白、元信息）计算 **Patch-ID（`git patch-id`）**，比对 `main` 里有没有等价内容补丁 | 如果当初合入时顺手解过冲突改了两行上下文，算出的 Patch-ID 会变化，仍需配合 `git diff` 人工复核 |

## 1. 拆解两条核心诊断命令

### `git branch -r --no-merged main`

```bash
git fetch origin
git branch -r --no-merged main
```

- **`git fetch origin`** 必须先跑，否则本地的 `origin/*` 远端跟踪引用可能是几周前的过期快照。
- **`-r`** 表示只看远端跟踪分支（看本地分支则不加 `-r`，全看用 `-a`）。
- **`--no-merged main`** 筛选出最新提交不在 `main` 祖先链上的分支。它适合用来发现漏合的功能分支或待清理的旧分支，但**不能单独证明代码没进 `main`**。

### `git cherry -v main <branch>`

```bash
git cherry -v main origin/chore/setup-shadcn-tailwind
git cherry -v main origin/feat/workspace-ui
```

终端会在每条提交前打上 `-` 或 `+` 前缀：

```text
- abc1234 初始化 shadcn-vue 与基础样式
+ def5678 调整侧边栏折叠动画
```

| 前缀 | 底层含义 | 工程结论 |
| :---: | :--- | :--- |
| **`-`** | 该提交的 Patch-ID 在 `main` 中已找到等价补丁 | 改动内容已经被 `main` 吸收 |
| **`+`** | `main` 中未找到等价补丁 | 仍有未进入 `main` 的改动，**严禁直接 `-s ours`** |

## 2. 最容易记反的两点（`..`）与三点（`...`）

看完 `cherry -v` 后，下一步一定要人工复核日志和文件差异。注意 `..` 和 `...` 在 `git log` 和 `git diff` 里的语义**完全不同**：

- **`git log main..origin/branch`（两点：集合差）**：列出 **`origin/branch` 可达、但 `main` 不可达**的所有提交，也就是“这个分支上还有哪些 commit 不在主线历史里”。如果在 `git log` 里写成三点 `main...origin/branch --left-right`，表示**对称差**（两边各自独有的提交一起列出来）。
- **`git diff main...origin/branch`（三点：相对共同祖先）**：在 `git diff` 里，三点语法专门表示先算出 `git merge-base main origin/branch` 找到共同祖先，再输出**共同祖先 → `origin/branch`** 的全部改动。它屏蔽了 `main` 后来新增的其他业务代码，只呈现这个旧分支想带来的净变化。

## 3. 标准的 4 步旧分支排查与处置流程

1. **刷新远端并列出候选分支**：
   ```bash
   git fetch origin
   git branch -r --no-merged main
   ```
2. **逐分支核对补丁指纹**：
   ```bash
   git cherry -v main origin/分支名
   ```
   全是 `-` 说明有效补丁已进主线；出现 `+` 说明还有改动待人工确认。
3. **人工看日志与三点 diff**：
   ```bash
   git log --oneline --decorate main..origin/分支名
   git diff main...origin/分支名
   ```
   重点核查：还有哪些提交、文件差异有没有价值、有没有遗漏的新代码/新配置/静态资源，还是仅仅历史父指针没连上。
4. **按核查结论分流处理**：

| 核查结论 | 推荐处置 |
| :--- | :--- |
| `cherry -v` 全为 `-`，且人工 diff 确认无遗漏 | `git merge -s ours --no-ff origin/分支名 -m "记录合并..."` 补齐历史血缘 |
| 存在 `+` 提交，且改动确实需要进 `main` | 走标准 [功能分支合并流程](/notes/git/feature-merge-workflow) 做 `git merge --no-ff` |
| 存在 `+` 提交，但需求已经确认废弃 | 不合并，按团队规范直接删除旧分支或归档 |
| 分支年代久远、冲突过多 | 先评估是否还需要该需求，需要则 `cherry-pick` 有效提交或基于最新 `main` 重做 |

## 4. 执行 `-s ours` 补历史后，提交图会发生什么

执行：

```bash
git merge -s ours --no-ff origin/chore/setup-shadcn-tailwind -m "记录合并 shadcn-vue 与工作台界面分支"
```

之后，`main` 上会多出一个 merge commit：它的文件内容与合并前的 `main` 完全一致，但它的第二父指针明确指向了 `origin/chore/setup-shadcn-tailwind`。从 DAG 祖先关系看，这个旧分支已被 `main` 完整包含；再次运行 `git branch -r --no-merged main` 时，它就会干净消失。

最后避开四个常见坑：别只看 `--no-merged` 就直接合并、别只看 `git cherry` 不人工看 diff、出现 `+` 绝不用 `-s ours`、判断前千万别忘了先 `git fetch origin`。

---
title: 合并验证清单
sidebarTitle: 合并验证
---

# 合并验证清单与紧急回滚预案

合并从来不是 `git merge` 返回退出码 `0` 就结束了。把验证拆成**合并前**和**合并后**两次，是因为它们拦截的是两类完全不同的故障：

| 验证阶段 | 回答的核心问题 | 专门拦截哪类风险 |
| :--- | :--- | :--- |
| **合并前验证（功能分支）** | 这个功能分支**自己**是不是好的？ | 语法错、漏导包、分支内部类型报错、单元测试挂掉 |
| **合并后验证（`main` 主线）** | `main` 合并后**整体**是不是好的？ | 冲突解决错误、主线新改动与功能分支接口不兼容、依赖版本打架、构建脚本变化、大小写路径问题 |

哪怕 Git 在文本层面零冲突自动合并成功，编译器和运行时依然可能直接报错，所以第二次验证绝对不能省。

## 四道发布门禁清单

### 门禁 1：合并前（留在功能分支）
- 跑 `git status --short --branch` 和 `git branch --show-current`，确认在目标功能分支且工作区干净，没有未提交改动。
- 跑 `git log --oneline --decorate -n 8`，确认最近提交就是要合并的功能提交，没有临时调试提交或误提交敏感信息。
- 完整跑完后端编译/测试与前端构建；**只要失败就不合并**，留在功能分支修完重测。

### 门禁 2：合并中（切回 `main`）
- 依次执行 `git fetch origin` → `git checkout main` → `git pull --ff-only origin main`。
- 如果 `pull --ff-only` 失败，说明本地 `main` 与远端 `main` 已经分叉，先跑 `git log --oneline --decorate --graph -n 20` 看清历史，绝不强行 pull。
- 执行 `git merge --no-ff 分支名 -m "中文说明"`，合完后跑 `git status --short --branch` 和 `git log --oneline --decorate -n 5`，确认仍在 `main`、无未解冲突、顶部是 merge commit。

### 门禁 3：合并后（在 `main` 上复检）
- 在 `main` 上把后端编译/测试与前端构建**完整重跑一遍**。
- 运行 `git diff --check`，检查 trailing whitespace（行尾多余空格）、空白格式问题和 patch 层面错误；若失败，修掉后再提交或 amend 未推送的合并提交。
- 如果这一步验证失败，**绝不 push**。

### 门禁 4：推送前终审
- 再看一次 `git status --short --branch` 和 `git log --oneline --decorate -n 5`，期望显示 `## main`、工作区干净、顶部为合并提交或后续修复提交。
- 执行 `git push origin main`。
- 若 push 被拒（通常是远端 `main` 又有同事新推了提交），先跑 `git fetch origin` 和 `git log --oneline --decorate --graph --all -n 30` 看清分叉，**`main` 上不要乱用 `--force`**。

## 多技术栈验证命令参考

::: code-group
```bash [Python 后端]
# 基础语法与模块导入编译
uv run python -m py_compile main.py chapter_parser.py story_elements.py script_yaml.py llm\base.py llm\env_loader.py llm\factory.py llm\providers\common.py llm\providers\openai.py llm\providers\anthropic.py

# 单元测试与静态类型检查（若项目已配置）
uv run pytest
uv run mypy .
```

```bash [Node / 前端]
npm run build
npm run lint     # ESLint / Biome
npm test         # 单元测试
```

```bash [VitePress 文档站]
pnpm run docs:build
```

```bash [Java / Go 后端]
# Maven / Gradle
mvn test

# Go
go test ./...
```

```bash [通用收尾体检]
git diff --check
```
:::

## 旧分支清理前的专属核对

看到 `git branch -r --no-merged main` 列出历史旧分支时，千万别跳过核对直接 `-s ours`：

```bash
git cherry -v main origin/chore/setup-shadcn-tailwind
git cherry -v main origin/feat/workspace-ui
```

- **全是 `-`**：再用 `git log --oneline --decorate main..origin/分支名` 和 `git diff main...origin/分支名` 人工复核无遗漏代码后，执行 `git merge -s ours --no-ff origin/分支名 -m "记录合并..."`，确认无误后 `git push origin main`。
- **出现 `+`**：立即停止 `-s ours`，逐条看差异再决定真实合并还是废弃。

## 验证失败后的处置与双态回滚

- **合并前失败**：问题出在功能分支本身。留在功能分支修复 → 提交 → 重跑验证 → 通过后再合并。
- **合并后失败**：先**停住不要 push**。如果是小问题，直接在 `main` 上修好、提交并重跑完整验证；如果想直接撤回这次合并，按**有没有推送远端**走两条完全不同的回滚路径：

1. **还没推送远端（仅影响本地 `main`）**：
   先跑 `git status --short --branch` 和 `git log --oneline --decorate -n 5` 确认栈顶就是刚产生的 merge commit，然后执行：
   ```bash
   git reset --hard HEAD~1
   ```
   这会回退合并提交并丢弃工作区改动（如果反悔，回退前的 commit 仍记录在 `ORIG_HEAD` 和 `git reflog` 里）。

2. **已经推送到了远端 `main`（公共历史）**：
   不要在公共主线上 `reset --hard` 再强推，改用安全的新增反向提交：
   ```bash
   git revert -m 1 <merge-commit>
   ```
   **为什么必须带 `-m 1`？** 因为 merge commit 有两个父节点，Git 不知道你想保留哪一边。`-m 1` 表示以第一父节点（合并前的 `main` 主线）为主线，把第二父节点（功能分支）带来的全部改动反向抵消掉。

::: warning 进阶坑：`revert` 掉一次合并后，以后想再合回同一个分支怎么办？
当你用 `git revert -m 1 M` 撤掉功能分支后，在 Git 的 DAG 里，`feature` 分支的旧提交**依然是 `main` 的祖先**。以后如果你在 `feature` 上修好 bug 再直接 `git merge feature`，Git 会认为最初那些提交已经合过了，只合你新加的那几个 commit，导致最初的功能代码全部丢失。正确做法是先**再 revert 一次那个 revert commit**（把原始改动重新放回主线），或者把整个 `feature` 分支 `rebase` 成新 commit 后再合并。
:::

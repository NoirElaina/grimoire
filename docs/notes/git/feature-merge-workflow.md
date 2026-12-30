---
title: 功能分支合并流程
sidebarTitle: 功能分支合并
---

# 功能分支合并流程：9 步安全合回 `main`

当你在一个功能分支（例如 `feat/story-elements-ai`）上开发完成，准备把它合并到 `main` 并推送远端时，最稳的做法不是一口气敲完 `checkout → merge → push`，而是严格按 9 步走完——核心是把**功能分支自检**和**合后主线复检**做成两道独立门禁，因为“功能分支自己能跑”和“合进 `main` 后整体能跑”完全是两回事。

<NoteFlow :steps="[
  { title: '看清当前现场', tag: 'Step 1', desc: '确认所在分支、工作区干净、最近提交符合预期。' },
  { title: '功能分支自检', tag: 'Step 2 · 门禁 1', desc: '在功能分支跑通后端编译与前端构建，验证分支本身可用。' },
  { title: '同步远端并切回 main', tag: 'Step 3 ~ 5', desc: 'git fetch origin → git switch main → git pull --ff-only origin main。' },
  { title: '非快进合并功能分支', tag: 'Step 6', desc: 'git merge --no-ff 分支名 -m &quot;中文合并说明&quot;，保留清晰的功能边界。' },
  { title: 'main 复检与空白检查', tag: 'Step 7 ~ 8 · 门禁 2', desc: '在合并后的 main 上重跑全量构建，并执行 git diff --check。' },
  { title: '推送远端 main', tag: 'Step 9', desc: '终审当前分支与状态无误后执行 git push origin main。' }
]" />

## 第一步：看清当前现场

进入项目根目录，先核对当前分支、工作区洁净度和最近提交：

```bash
cd D:\Issue\MicrosoftVSCode\temp\Xengineer\ScriptCraft
git status --short --branch
git branch --show-current
git log --oneline --decorate -n 8
```

| 命令 | 核对要点 |
| :--- | :--- |
| `git status --short --branch` | 看当前分支、是否有未提交改动（`M` / `??`）、是否领先或落后远端 |
| `git branch --show-current` | 只输出当前分支名，避免信息多时看错分支 |
| `git log --oneline --decorate -n 8` | 确认最近提交和分支指针位置符合预期，没有临时调试提交 |

如果 `git status --short` 里还有未提交的 `M` 或 `??` 文件，**不要带着脏工作区切分支或合并**——先明确决定提交、丢弃还是 `git stash push -m "..."` 收起来。

## 第二步：合并前验证功能分支（第一道门禁）

如果功能分支自己都编译不过，合进 `main` 后只会让排错成本翻倍。以 Python 后端 + Node 前端的项目为例，先在功能分支把两端构建全部跑通：

```bash
# 后端：检查 Python 语法错误、模块可编译性与基础导入路径
cd backend
uv run python -m py_compile main.py chapter_parser.py story_elements.py script_yaml.py llm\base.py llm\env_loader.py llm\factory.py llm\providers\common.py llm\providers\openai.py llm\providers\anthropic.py

# 前端：检查 TypeScript 类型、Vite 配置、依赖与完整打包流程
cd ..\frontend
npm run build

# 回到仓库根目录
cd ..
```

只要这一步失败，立刻停住留在功能分支修完重测，绝不合并。

## 第三步：拉取远端最新引用

```bash
git fetch origin
```

`fetch` 只更新本地的 `origin/main` 和其他远端跟踪引用，**不改当前工作区，也不自动合并**。合并前跑这一步，是为了基于最新的远端状态判断 `main` 期间有没有别人推了新提交。

## 第四步：切回 `main`

```bash
git switch main
# 旧版本 Git：git checkout main
```

前面确认工作区干净，就是为了防止切换失败，或把未提交的临时文件带到 `main` 混进合并提交里。

## 第五步：快进同步远端 `main`

```bash
git pull --ff-only origin main
```

这里刻意不用普通 `git pull`，而是强制加 `--ff-only`：只允许 fast-forward 快进更新。只要本地 `main` 和 `origin/main` 发生了分叉，命令就会直接失败报错，绝不会在同步阶段意外产生多余的 `Merge branch 'main' of ...` 节点，把真正的 merge commit 只留给功能分支合入。

如果 `--ff-only` 失败，**不要顺手改普通 `git pull` 硬合**，先查清分叉原因：

```bash
git status --short --branch
git log --oneline --decorate --graph -n 20
```

确认是本地 `main` 误提交了东西（把误提交切到新分支，再让 `main` 对齐 `origin/main`），还是远端 `main` 有同事的新提交。

## 第六步：非快进合并功能分支

```bash
git merge --no-ff feat/story-elements-ai -m "合并 AI 剧本 YAML 生成与预览功能"
```

加上 `--no-ff` 后，即便此时可以快进，Git 也会强制创建一个双父节点的 merge commit：历史里能清晰看到“这个功能分支是在这里合进来的”，中文合并说明直接对应业务需求，日后需要整块回滚也极方便。

### 合并遇到冲突怎么办

当两边修改了同一段代码时，Git 会暂停合并，并在 `.git/` 下写入 `MERGE_HEAD`（记录被合并分支的 commit 哈希）和 `MERGE_MSG`。此时按四步收口：

1. 运行 `git status` 找到所有标记为 `both modified` 的冲突文件；
2. 逐个打开文件，理解两边业务逻辑后合并出正确结果，删干净 `<<<<<<<`、`=======`、`>>>>>>>` 标记；
3. 执行 `git add 冲突文件` 把解决后的结果写入暂存区；
4. 执行 `git commit` 完成合并（Git 会自动读取 `MERGE_HEAD` 作为第二父节点）。

如果中途发现冲突太棘手想撤回重来，运行 `git merge --abort` 即可退回合并前的干净状态。**冲突没彻底解决并验证前，绝不能执行 `git push`。**

## 第七步：合并后再验证 `main`（第二道门禁）

功能分支自己能构建，不代表合进 `main` 后整体还能构建——合并过程可能引入冲突解错、两边接口签名不兼容、依赖版本变动或类型错误。把后端编译和前端构建在 `main` 上**完整重跑一遍**：

```bash
cd backend
uv run python -m py_compile main.py chapter_parser.py story_elements.py script_yaml.py llm\base.py llm\env_loader.py llm\factory.py llm\providers\common.py llm\providers\openai.py llm\providers\anthropic.py

cd ..\frontend
npm run build

cd ..
```

## 第八步：检查 diff 空白与格式问题

```bash
git diff --check
```

它主要扫描行尾多余空格（trailing whitespace）、未删净的冲突标记和 patch 层面空白错误。它不能替代测试和构建，但是推送前性价比极高的最后一道扫尾体检。

## 第九步：推送前终审并 `push main`

```bash
git status --short --branch
git log --oneline --decorate -n 5
git push origin main
```

确认终端显示当前分支确实是 `main`、工作区干净、顶部就是刚生成的 merge commit，再执行推送。

## 可复用完整模板

::: details 展开完整 9 步命令脚本（替换分支名和项目验证命令即可）
```bash
git status --short --branch
git branch --show-current
git log --oneline --decorate -n 8

# 在功能分支验证
cd backend
uv run python -m py_compile main.py chapter_parser.py story_elements.py script_yaml.py llm\base.py llm\env_loader.py llm\factory.py llm\providers\common.py llm\providers\openai.py llm\providers\anthropic.py
cd ..\frontend
npm run build
cd ..

# 同步 main 并合并
git fetch origin
git checkout main
git pull --ff-only origin main
git merge --no-ff feat/story-elements-ai -m "合并 AI 剧本 YAML 生成与预览功能"

# 合并后在 main 上复检
cd backend
uv run python -m py_compile main.py chapter_parser.py story_elements.py script_yaml.py llm\base.py llm\env_loader.py llm\factory.py llm\providers\common.py llm\providers\openai.py llm\providers\anthropic.py
cd ..\frontend
npm run build
cd ..

# 空白检查与推送
git diff --check
git status --short --branch
git log --oneline --decorate -n 5
git push origin main
```
:::

## 最常见的五个合并失误

1. **没验证功能分支就直接合并**：合完报错后，分不清问题来自功能分支本身还是合并冲突。
2. **合并前不同步远端 `main`**：远端 `main` 已有同事新提交，基于旧 `main` 合并完推送被拒，被迫再拉再合把历史搞乱。
3. **同步 `main` 时用普通 `git pull`**：本地一有分叉就悄悄生成多余的 merge commit，固定用 `git pull --ff-only origin main`。
4. **合并后省掉第二次验证**：多人协作时文本合并可能零冲突，但函数签名或依赖版本已经不兼容。
5. **在错误分支推送**：推送前务必看 `git branch --show-current` 与 `git status --short --branch`。

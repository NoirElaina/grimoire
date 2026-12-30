---
title: Git 基础命令
sidebarTitle: 基础命令
---

# Git 高频命令工作台

Git 命令如果按字母表死背，过两天就忘，还特别容易在关键时刻敲错撤销命令把代码搞丢。更稳的记法是按**开发场景**和**风险等级**分组：先看现场，再看差异，再精准暂存与提交，需要撤销或切分支时先确认改动落在哪一层再动手。

## 全景速查表

| 场景 | 首选命令 | 备选 / 进阶 | 风险等级 |
| :--- | :--- | :--- | :---: |
| 看现场状态 | `git status --short --branch` | `git status` | 安全只读 |
| 看差异 | `git diff` / `git diff --cached` | `git diff main...feat/xxx` | 安全只读 |
| 暂存改动 | `git add 文件` / `git add -p` | `git add .` / `git add -u` | 修改暂存区 |
| 提交历史 | `git commit -m "说明"` | `git commit --amend` | 写入对象库 |
| 看历史与某次提交 | `git log --oneline --decorate --graph --all` | `git show --name-status <id>` | 安全只读 |
| 撤销工作区 / 暂存区 | `git restore --staged 文件` | `git restore 文件` / `git clean -nd` | 中~高危 |
| 回退提交 | `git reset --soft HEAD~1` | `--mixed` / `--hard` + `reflog` | 中~高危 |
| 管理分支 | `git switch -c 分支` / `git switch 分支` | `git branch -d` / `-D` | 安全~高危 |
| 合并分支 | `git merge --no-ff 分支 -m "说明"` | `git merge --abort` | 写入对象库 |
| 同步远端 | `git fetch origin` / `git pull --ff-only origin main` | `git push origin 分支` | 影响远端 |
| 临时封存 | `git stash push -m "说明"` | `git stash pop` / `apply` | 临时栈 |
| 版本标签 | `git tag -a v1.0.0 -m "说明"` | `git push origin v1.0.0` | 标记版本 |

## 1. 观察现场：`status`、`diff`、`log`、`show`

动手改历史或切分支之前，先用只读命令把当前状态看清楚。

### `git status --short --branch` 两列状态码速读

最常用的紧凑写法是 `git status --short --branch`（想看完整中文/英文操作提示时跑 `git status`）：

```text
## main...origin/main [ahead 1]
 M docs/notes/git/index.md
?? docs/notes/git/basic-commands.md
```

首行 `## main...origin/main` 显示当前分支、远端跟踪关系以及领先/落后提交数；下方每行最前面是**两列状态码 `XY`**——左列 `X` 是**暂存区相对 HEAD** 的状态，右列 `Y` 是**工作区相对暂存区**的状态：

| 状态码 | 含义 |
| :---: | :--- |
| ` M` | 仅工作区修改，尚未 `git add` |
| `M ` | 修改已放进暂存区 |
| `MM` | 暂存之后又在工作区继续修改了同一文件 |
| `A ` | 新增文件已暂存 |
| `D ` / ` D` | 文件已删除（暂存区 / 工作区） |
| `R ` | 文件已重命名 |
| `UU` | 合并冲突中（双方修改了同一处） |
| `??` | 未跟踪的新文件 |

### `git diff` 的五种视角

```bash
git diff                                # 1. 工作区 vs 暂存区（还没 git add 的改动）
git diff --cached                       # 2. 暂存区 vs HEAD（下一次 commit 真正要提交的内容，等价 --staged）
git diff HEAD                           # 3. 工作区 vs HEAD（已暂存 + 未暂存的全部未提交改动）
git diff abc123 def456                  # 4. 任意两个提交之间的差异（后面均可跟具体文件路径）
git diff main...feat/story-elements-ai  # 5. 功能分支相对它和 main 共同祖先的全部改动（合并前审阅必用）
```

配合 `--stat` 可以只看改动文件和增删行数统计，配合 `--word-diff` 适合核对文档段落里的细微文字改动。

### `git log` 与 `git show` 历史溯源

```bash
git log --oneline --decorate -n 8                      # 简洁看最近 8 条提交和分支指针
git log --oneline --decorate --graph --all -n 30       # 图形化看全部分支分叉与合并拓扑
git log --oneline --follow -- docs/notes/git/index.md  # 追踪单个文件历史（--follow 可跨重命名追踪）
git log -S "DefaultPawnClass" --oneline                # 考古神器（Pickaxe）：查哪次提交增删了某个关键字
git show abc123                                        # 查看某次提交的完整元信息与 diff
git show --name-status abc123                          # 只看这次提交增删改了哪些文件
```

## 2. 精准暂存与规范提交

- **按需暂存**：`git add file1 file2` 只暂存指定文件；`git add -u` 只暂存已被跟踪文件的修改和删除（不误加新产生的临时文件）；`git add .` 会把当前目录下新增、修改、删除全部放进暂存区，用完务必跑 `git diff --cached` 复核一遍，确认没有无关文件和敏感密钥。
- **按代码块交互暂存（`git add -p`）**：同一个文件里顺手改了功能 A 和格式化 B，想拆成两次干净的提交时，`git add -p` 会逐个代码块（hunk）问你要不要暂存：`y` 暂存、`n` 跳过、`s` 继续拆分成更小的块、`e` 手动编辑补丁、`q` 退出。
- **写出有信息量的提交说明**：`git commit -m "新增 Git 基础命令笔记"` 要写清“做了什么、为什么做”，别写 `update`、`fix`、`改一下`。
- **修补刚做的上一次提交（`git commit --amend`）**：刚提交完发现漏了一个文件或写错了说明，且**还没推送远端**时，先把漏掉的文件 `git add` 进来，再执行 `git commit --amend`（不想改提交说明就加 `--no-edit`）。

::: warning 为什么已推送的提交不要随便 `--amend`？
commit 的 SHA-1 哈希是由根 `tree`、父提交哈希、作者时间戳和提交说明共同算出来的。`--amend` 并不是原地编辑旧提交，而是**生成了一个全新 SHA-1 的 commit 替代旧 commit**。一旦已经推送到共享分支，再 `--amend` 就会导致本地和远端历史分叉。
:::

## 3. 撤销修改与回退历史：先看改动在哪一层

撤销最怕误伤，动手前先分清楚改动在**工作区**、**暂存区**还是**已经 commit**。

### 工作区与暂存区撤销

| 目标 | 命令 | 安全性 | 底层发生了什么 |
| :--- | :--- | :---: | :--- |
| 取消暂存（保留工作区代码） | `git restore --staged 文件名` | 安全 | 把 `.git/index` 中该文件恢复成 `HEAD` 版本，工作区不动 |
| 丢弃单文件未暂存修改 | `git restore 文件名` | 不可逆 | 用 `.git/index` 覆盖工作区文件，改动直接消失（先跑 `git diff 文件名` 确认） |
| 丢弃当前目录全部修改 | `git restore .` | 高危 | 覆盖当前目录下所有已跟踪文件，不要随手敲 |
| 从历史提交恢复某文件 | `git restore --source=HEAD~1 文件名` | 可控 | 直接把某个历史版本的文件拷回工作区 |
| 清理未跟踪文件与目录 | `git clean -nd` → `git clean -fd` | 高危 | 先用 `-n`（dry-run）预览会被删的 `??` 文件，确认无误再换 `-f` |

### `git reset` 三档影响范围与 `reflog` 救命

`git reset` 的核心动作是**移动当前分支指针**（比如回退到 `HEAD~1`），三个参数决定暂存区和工作区要不要跟着重置：

| 模式 | 命令 | 移动分支指针 | 重置暂存区 (`.git/index`) | 重置工作区 | 适用场景 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `--soft` | `git reset --soft HEAD~1` | 是 | 否（改动留在暂存区） | 否 | 刚提交完想重写说明，或把多次琐碎提交压成一次 |
| `--mixed`（默认） | `git reset HEAD~1` | 是 | 是（暂存区清空） | 否（改动留在工作区） | 撤销提交后重新挑选哪些文件该 `git add` |
| `--hard` | `git reset --hard HEAD~1` | 是 | 是 | 是（彻底丢弃） | 彻底放弃本地未推送的提交和改动；**严禁在公共 `main` 用完强推** |

::: tip 不小心 `git reset --hard` 丢了已经提交的 commit 怎么救？
只要改动曾经 `git commit` 过，那个 commit 对象在本地 `.git/objects` 里通常还会保留至少 30~90 天（直到 GC 过期）。执行 `git reflog` 找到回退前的 commit 哈希（例如 `a1b2c3d`），再执行 `git reset --hard a1b2c3d` 或 `git switch -c rescue a1b2c3d` 就能完整捞回来。**注意：从未 `commit` 过的工作区未暂存改动不在 reflog 里，丢了就真丢了。**
:::

## 4. 分支、合并、Stash、Tag 与配置

::: code-group
```bash [分支管理]
git branch                      # 查看所有本地分支
git branch -a                   # 查看本地 + 远端跟踪分支
git branch --show-current       # 只打印当前分支名
git switch -c feat/login        # 新建并切换到功能分支（旧命令：git checkout -b）
git switch main                 # 切换已有分支（旧命令：git checkout）
git branch -d feat/login        # 安全删除（会检查是否已合并进当前分支）
git branch -D feat/login        # 强制删除（未合并也删，慎用）
```

```bash [合并与冲突处理]
git switch main
git pull --ff-only origin main
git merge --no-ff feat/login -m "合并登录功能"

# 遇到冲突时，Git 暂停合并并在文件里插入冲突标记：
# <<<<<<< HEAD
# 当前分支内容
# =======
# 被合并分支内容
# >>>>>>> feat/login
git status                      # 查看 both modified 冲突文件清单
# 理解两边业务语义后保留正确代码并删掉全部标记，不要只删标记不看逻辑
git add 冲突文件
git commit                      # 完成合并提交（若想放弃本次合并则执行 git merge --abort）

# 推荐开启 zdiff3 冲突样式，冲突块里会多出一段“共同祖先原始内容”，判断改动意图轻松很多：
git config --global merge.conflictStyle zdiff3
```

```bash [Stash 临时封存]
# 写功能写到一半，突然需要切去修线上紧急 bug：
git stash push -m "临时保存登录页修改"
git stash push -u -m "连同未跟踪的新文件一起保存"
git stash list                  # 查看暂存栈列表
git stash show -p stash@{0}     # 预览某条 stash 里的具体改动
git stash pop                   # 恢复栈顶改动并从栈中弹出删除
git stash apply stash@{0}       # 仅恢复到工作区，保留栈记录
git stash drop stash@{0}        # 手动删除某条 stash
# 底层原理：stash 会在 refs/stash 下创建一条特殊的 WIP commit（把工作区和暂存区分别存为父节点）。
# 它适合短时间临时中转，重要改动不要长期只堆在 stash 里。
```

```bash [Tag 版本标签与配置优先级]
git tag v1.0.0                          # 轻量标签（类似不会移动的分支指针）
git tag -a v1.0.0 -m "发布 1.0.0"       # 附注标签（写入独立 tag 对象，含打标人、时间、说明）
git tag                                 # 列出所有标签
git push origin v1.0.0                  # 推送单个标签到远端
git push origin --tags                  # 一次性推送所有本地标签

# Git 配置按 --local（仓库级）> --global（用户级）> --system（系统级）覆盖生效：
git config --list --show-origin         # 查看全部生效配置及其所在文件路径
git config --global user.name "你的名字"
git config --global user.email "你的邮箱"
```
:::

## 5. 完整日常节奏与高危命令护栏

一套从早到晚可以直接套用的日常节奏：

```bash
# 1. 开始工作：同步 main 并切出新功能分支
git status --short --branch
git switch main
git pull --ff-only origin main
git switch -c feat/new-feature

# 2. 开发提交循环
git status --short && git diff
git add 文件 && git diff --cached
git commit -m "实现某某功能"
git push origin feat/new-feature

# 3. 验收完毕合回 main
git switch main
git pull --ff-only origin main
git merge --no-ff feat/new-feature -m "合并某某功能"
npm run build && git diff --check
git push origin main
```

### 高危命令检查表

执行下面这些命令前，先跑 `git status --short --branch` 和 `git log --oneline --decorate -n 8` 看清现场：

| 命令 | 风险点 | 安全替代 / 防护动作 |
| :--- | :--- | :--- |
| `git reset --hard` | 清空目标提交之后的所有工作区与暂存区改动 | 先确认改动已提交，或改用 `--soft` / `--mixed` |
| `git clean -fd` | 直接从磁盘删除未跟踪文件 | 必须先跑 `git clean -nd` 预览清单 |
| `git branch -D` | 跳过合并校验强删分支引用 | 默认先用 `-d`；误删短期内可靠 `git reflog` 找回 |
| `git checkout .` | 旧式丢弃工作区修改，容易误用 | 改用语义更清晰的 `git restore <文件>` |
| `git push --force` | 粗暴改写远端历史，可能直接冲掉同事刚推的提交 | 公共 `main` 严禁强推；个人功能分支 rebase 后改用 `git push --force-with-lease`（带远端引用乐观锁校验，一旦有人更新过远端就会拒绝覆盖） |

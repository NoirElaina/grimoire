---
title: Git 入门
sidebarTitle: Git 入门
---

# Git 入门：从四个区域到底层对象图

没有版本控制的项目目录，很快就会长成 `项目-final`、`项目-final-改`、`项目-final-真的最终版`、`项目-final-别删这个`。Git 解决的不是“多存几份备份”，而是回答工程协作里最核心的六个问题：我改了什么、什么时候改的、谁改的、能不能回到之前的状态、能不能和别人并行开发、能不能把新功能放进独立分支而不污染主线。

先建立一个清醒的边界认知：**Git 管什么，不管什么。**

- **Git 管的是仓库里的文件快照与历史指针**：新增了什么文件、删除了什么文件、哪些行内容变了、哪些改动已提交、当前分支指向哪个提交、本地和远端相差几个提交。
- **Git 完全不管代码的运行时正确性**：代码能不能编译、需求对不对、依赖装没装、数据库表结构有没有迁移，Git 一概不关心。

所以 **`git commit` 成功绝不等于项目验证通过**，提交和合并前依然要自己跑构建、测试和 lint。

## 四个区域：一份改动是怎么走到远端的

学 Git 最容易晕，是因为把“改了文件”和“提交了代码”混成一件事。其实每一份代码从敲下键盘到被同事拉下来，都要依次穿过四个区域：

<NoteFlow :steps="[
  { title: '工作区 (Working Tree)', desc: '编辑器里直接修改磁盘文件，用 git status 与 git diff 检查改动。' },
  { title: '暂存区 (.git/index)', tag: 'git add', desc: '把本次准备提交的快照登记进候选清单，git diff --cached 复核。' },
  { title: '本地仓库 (.git/objects)', tag: 'git commit', desc: '将暂存区打包成不可变 commit 快照写入本地对象库。' },
  { title: '远端仓库 (origin)', tag: 'git push', desc: '把本地提交推送到共享远端仓库。' }
]" />

- **工作区（Working Tree）**：编辑器里直接看到的磁盘文件（例如刚改的 `src/main.js`、`README.md`）。所有编辑最先发生在这里，用 `git status` 和 `git diff` 查看。
- **暂存区（Index）**：下一次 commit 的“候选清单”。执行 `git add README.md` 只是把当前这份快照登记进暂存区，**`git add` 不是提交**。
- **本地仓库（Local Repository）**：保存已经正式提交的历史快照。执行 `git commit -m "更新 README"` 之后，暂存区里的改动才会永久写入本地历史。
- **远端仓库（Remote Repository）**：托管在 GitHub、GitLab 或 Gitee 上的团队共享仓库，默认别名叫 `origin`。只有 `git push` 之后别人才拉得到。

一次提交的日常最小循环非常固定：

```bash
git status --short               # 1. 看工作区哪些文件动过
git diff                         # 2. 看还没暂存的具体行差异
git add src/main.js              # 3. 把改动放进暂存区
git diff --cached                # 4. 复核下一次 commit 真正要提交的内容
git commit -m "实现首页数据加载"   # 5. 生成正式提交写入本地仓库
```

## 掀开 `.git` 目录：对象数据库与提交的真实结构

很多资料把 commit 说成“存了一堆 diff 补丁”，这其实是个常见误解。在底层，`.git/` 是一个**内容寻址文件系统（Content-Addressable Storage）**，每一次 `commit` 都是**项目在某个时间点的完整快照**——没改动的文件直接复用旧对象指针，不会重复拷贝。

打开仓库根目录隐藏的 `.git/` 文件夹，核心结构非常干净：

| 目录 / 文件 | 底层作用 |
| :--- | :--- |
| `.git/objects/` | 对象数据库，按哈希前 2 位分目录存储 `blob`、`tree`、`commit`、`tag` 四种 zlib 压缩对象 |
| `.git/index` | 暂存区二进制索引文件，记录每个已暂存文件的路径、mtime/size 缓存和对应的 `blob` 哈希 |
| `.git/refs/heads/` | 本地分支指针目录，每个文件就是一条分支（如 `main`），里面只存 40 位 commit 哈希 |
| `.git/refs/remotes/` | 远端跟踪分支目录（如 `origin/main`），记录上次 `fetch` 拿到的远端 commit 哈希 |
| `.git/HEAD` | 指示当前所在位置，正常情况下是一行纯文本：`ref: refs/heads/main` |
| `.git/logs/HEAD` | 记录 `HEAD` 的每一次移动轨迹，正是 `git reflog` 能救命的数据来源 |
| `.git/config` | 当前仓库专属配置（远端 URL、分支上游跟踪关系、局部用户名等） |

`.git/objects` 里的四种不可变对象各司其职：

1. **`blob`（文件内容对象）**：只存单个文件的压缩内容，连文件名都不存。两份内容完全相同的文件哪怕路径不同，也共享同一个 SHA-1 哈希对应的 `blob`。执行 `git add` 时，Git 就已经把新的 `blob` 写进对象库，并把哈希登记进 `.git/index`。
2. **`tree`（目录树对象）**：相当于文件夹清单，记录每一项的文件权限位（如 `100644` 普通文件、`100755` 可执行文件）、文件名，以及它指向的 `blob` 或子目录 `tree` 的哈希。
3. **`commit`（提交快照对象）**：指向一个根 `tree` 哈希，并附带作者、提交者、时间戳、提交说明和一个或多个父提交（`parent`）哈希。无数个 commit 靠父指针连成一张**有向无环图（DAG）**。
4. **`tag`（附注标签对象）**：执行 `git tag -a v1.0.0 -m "..."` 时生成的独立对象，指向某个 commit 并记录打标人、时间、说明甚至 GPG 签名。

## 分支与 `HEAD`：为什么开分支只要几毫秒

理解了对象模型后，**分支**和 **`HEAD`** 的本质一眼就能看穿：

- **分支只是一个 41 字节的文本指针文件**：`main -> abc123` 的物理表现就是 `.git/refs/heads/main` 里写着 `abc123...` 和一个换行符。每次新提交，Git 只是把当前分支文件里的哈希改写成新 commit 的哈希。
- **为什么要用分支隔离工作？** 让 `main` 始终保持稳定主线；登录开发放 `feat/login`，订单开发放 `feat/order`，导航栏修复放 `fix/navbar`。不同工作天然隔离，功能写到一半也不影响 `main`，合入后出问题还能按分支边界整块回滚。
- **`HEAD` 是指向当前分支的指针**：正常情况下形成两级引用 `HEAD -> main -> abc123`。切分支时，Git 把 `.git/HEAD` 改写成 `ref: refs/heads/feat/login`，再按目标 commit 的 `tree` 刷新暂存区和工作区。

```bash
git switch -c feat/login             # 从当前提交新建分支并切过去（旧命令：git checkout -b feat/login）
git branch --show-current            # 查看当前所在分支名
git branch                           # 列出所有本地分支
git log --oneline --decorate -n 8    # 看最近 8 条提交与指针位置（如 HEAD -> main, origin/main）
git log --oneline --decorate --graph --all -n 30  # 图形化查看全部分支拓扑
```

::: warning 什么是 Detached HEAD（游离头指针）？
如果你直接检出了一个具体的 commit 哈希或 tag（例如 `git checkout abc123`），`HEAD` 不再指向任何分支名，而是直接写死那个 commit 哈希，终端会提示 `You are in 'detached HEAD' state`。

此时你可以正常查看历史和编译测试；但如果在这个状态下产生了新提交，随后又切回 `main`，这些新提交没有任何分支指针指向它们，时间一长会被 `git gc` 当作悬空对象回收。如果确实想保留这些提交，立刻执行 `git switch -c rescue-branch` 给它挂个新分支名即可。
:::

## 本地与远端：`main` 不是 `origin/main`

本地仓库只在你电脑上；远端仓库（默认名 `origin`）托管在 GitHub、GitLab、Gitee 上。用 `git remote -v` 可以查看当前绑定的 fetch / push 地址：

```text
origin  https://github.com/user/project.git (fetch)
origin  https://github.com/user/project.git (push)
```

最容易让人混淆的是本地 `main` 和 `origin/main`：

| 名称 | 物理位置 | 真实含义 |
| :--- | :--- | :--- |
| `main` | `.git/refs/heads/main` | 你自己本地可以提交、合并、切换的工作分支 |
| `origin/main` | `.git/refs/remotes/origin/main` | 你**上一次 `git fetch` 时**远端 `main` 所处位置的只读快照，不会自动实时联网刷新 |

基于这层关系，三条远端命令的分工非常清晰：

| 命令 | 底层动作 | 会改工作区吗 | 工程习惯 |
| :--- | :--- | :---: | :--- |
| `git fetch origin` | 拉取远端新对象，刷新 `origin/*` 引用，不自动合并 | 否 | 合并、清理旧分支前先跑，先看变化再动手 |
| `git pull --ff-only origin main` | `fetch` + 仅当可以快进时更新本地 `main` | 会 | 强烈建议带 `--ff-only`，本地和远端分叉时直接失败，避免意外生成 merge commit |
| `git push origin main` | 把本地 `main` 的新提交推到远端 `main` | 否 | 推送前先跑 `git status --short --branch` 和 `git branch --show-current`，避免在错误分支推送 |

## `.gitignore` 规则与已跟踪文件的处理

`.gitignore` 用来告诉 Git 哪些依赖目录、构建产物、日志和本地密钥不要纳入版本控制：

```text
node_modules/
dist/
.env
*.log
__pycache__/
.venv/
```

三条工程里非常实用的细节：

1. **斜杠与取反**：末尾带 `/`（如 `dist/`）只匹配目录；开头加 `!`（如 `!.env.example`）可以从忽略规则里豁免特定文件。
2. **排查“为什么某个文件被忽略了”**：执行 `git check-ignore -v 文件路径`，Git 会精确打印是哪一个 `.gitignore` 文件的第几行规则命中了它。
3. **只对尚未跟踪的文件生效**：如果 `.env` 之前已经被 `git commit` 进历史，事后再写进 `.gitignore` 是拦不住的，Git 会继续跟踪它的每次改动。此时需要把它从索引中移除，同时保留本地磁盘上的文件：

```bash
git rm --cached .env
git commit -m "停止跟踪本地 .env 文件"
```

## 新项目起步与日常协作最小闭环

::: code-group
```bash [从零初始化本地项目]
mkdir my-project && cd my-project
git init
git config --global user.name "你的名字"
git config --global user.email "你的邮箱"

git add .
git commit -m "初始化项目"

# 关联远端并首次推送（-u 会在 .git/config 里建立本地 main 与 origin/main 的上游跟踪关系）
git remote add origin https://github.com/user/my-project.git
git push -u origin main
```

```bash [克隆已有远端项目]
git clone https://github.com/user/project.git
cd project
# 克隆后会自动建好工作区、.git 对象库、默认分支以及 origin 远端配置
git status --short --branch
```

```bash [多人协作日常最小闭环]
# 1. 开工前同步主线
git fetch origin
git pull --ff-only origin main

# 2. 切出独立功能分支开发
git switch -c feat/login

# 3. 个人提交循环
git status --short
git diff
git add src/login.ts
git diff --cached
git commit -m "实现登录表单校验"

# 4. 验收通过后合回 main
git switch main
git pull --ff-only origin main
git merge --no-ff feat/login -m "合并登录功能"
```
:::

## 初学者最容易踩空的五个误区

1. **把 `git add` 当成提交**：`git add` 只负责暂存，真正写入历史、生成 commit ID 的是 `git commit`。
2. **以为 `git fetch` 会更新本地代码**：`fetch` 只更新 `origin/*` 引用，想更新当前分支还要配合 `pull`、`merge` 或 `rebase`。
3. **把 `origin/main` 当成本地 `main`**：`origin/main` 只是远端镜像快照，本地 `main` 需要你自己同步更新。
4. **以为提交成功等于代码正确**：Git 只管版本快照，代码对不对要靠 build、test、lint 和人工 review。
5. **直接在 `main` 上边改边提交**：保持 `main` 稳定，新功能和修复一律开独立分支，验证通过后再合回主线。

# Grimoire (灰之魔女的魔导书)

`Grimoire` 是一个基于 VitePress 构建的个人技术知识库与工程札记站，旨在持续沉淀系统架构、底层原理、核心框架源码与生产实战笔记。

## 专题涵盖

- **Agents**：多 Agent 编排模式、Prompt 规范、工具调用协议、上下文记忆与评测
- **Java 后端**：Spring 源码与生命周期、并发模型、事务隔离与传播、生产故障排查
- **Netty**：NIO 三大组件、Reactor 线程模型、ByteBuf 内存管理、编解码与协议设计、源码剖析
- **Unreal Engine**：Gameplay 核心框架、GameMode 与角色生成、Character 与组件架构
- **MySQL**：InnoDB 存储引擎、B+ 树索引底层、锁竞争与慢 SQL 调优
- **Redis**：高并发数据结构、缓存穿透与击穿治理、Redisson 分布式锁
- **RabbitMQ**：AMQP 消息拓扑、可靠投递、死信队列与幂等消费治理
- **Git**：分支协作模型、Rebase 原理与复杂冲突排查

## 技术栈

- VitePress 1.x
- Vue 3
- pnpm

## 本地启动

```bash
pnpm install
pnpm run docs:dev
```

## 常用命令

```bash
pnpm run docs:dev      # 启动本地开发热更新服务
pnpm run docs:build    # 编译全站静态资源（自动检查死链与语法）
pnpm run docs:preview  # 预览编译后的生产产物
```

## 项目结构

```text
grimoire/
├─ docs/
│  ├─ .vitepress/
│  │  ├─ config.ts       # 站点配置与动态侧边栏映射
│  │  └─ theme/          # 站点头部、样式定制
│  ├─ notes/             # 核心技术笔记
│  │  ├─ agents/         # AI Agent 专题
│  │  ├─ git/            # Git 版本控制
│  │  ├─ java-backend/   # Java 后端与 Spring 体系
│  │  ├─ netty/          # Netty 与 NIO 网络编程
│  │  ├─ mysql/          # MySQL 数据库
│  │  ├─ rabbitmq/       # RabbitMQ 消息队列
│  │  ├─ redis/          # Redis 缓存与分布式
│  │  ├─ unreal/         # Unreal Engine 引擎与架构
│  │  └─ index.md        # 笔记中心导航索引
│  ├─ about.md           # 关于魔导书
│  └─ index.md           # 站点首页
├─ package.json
└─ pnpm-lock.yaml
```

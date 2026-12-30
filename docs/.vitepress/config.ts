import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type DefaultTheme } from 'vitepress'

const repoName = process.env.GITHUB_REPOSITORY?.split('/')[1]
const isUserSite = repoName?.toLowerCase() === 'noirelaina.github.io'
const base =
  process.env.GITHUB_ACTIONS && repoName && !isUserSite ? `/${repoName}/` : '/'
const docsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function resolveDocTitle(relPath: string, fallback?: string): string {
  try {
    const fullPath = resolve(docsRoot, 'notes', relPath)
    if (!existsSync(fullPath)) return fallback || relPath
    const source = readFileSync(fullPath, 'utf8')
    const fm = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
    const sidebarTitle = fm
      ?.match(/^sidebarTitle:\s*(.+)$/m)?.[1]
      ?.trim()
      .replace(/^['"](.*)['"]$/, '$1')
    const title = fm
      ?.match(/^title:\s*(.+)$/m)?.[1]
      ?.trim()
      .replace(/^['"](.*)['"]$/, '$1')
    const h1 = source.match(/^#\s+(.+)$/m)?.[1]?.trim()
    return sidebarTitle || title || h1 || fallback || relPath
  } catch {
    return fallback || relPath
  }
}

function doc(relPath: string, customTitle?: string): DefaultTheme.SidebarItem {
  const link = '/notes/' + relPath.replace(/\.md$/, '').replace(/(^|\/)index$/, '$1')
  return {
    text: customTitle || resolveDocTitle(relPath),
    link: link.endsWith('/') ? link : link
  }
}

type DocEntry = string | [file: string, title: string]

interface GroupConfig {
  text: string
  collapsed?: boolean
  items: DocEntry[]
}

function createTopicSidebar(topicDir: string, groups: GroupConfig[]): DefaultTheme.SidebarItem[] {
  return groups.map(g => ({
    text: g.text,
    collapsed: g.collapsed,
    items: g.items.map(item =>
      Array.isArray(item)
        ? doc(`${topicDir}/${item[0]}`, item[1])
        : doc(`${topicDir}/${item}`)
    )
  }))
}

export default defineConfig({
  title: 'Grimoire',
  description: '灰之魔女的魔导书',
  base,
  themeConfig: {
    search: {
      provider: 'local',
      options: {
        translations: {
          button: {
            buttonText: '搜索',
            buttonAriaLabel: '搜索'
          },
          modal: {
            noResultsText: '没有找到结果',
            resetButtonTitle: '清除查询条件',
            footer: {
              selectText: '选择',
              navigateText: '切换',
              closeText: '关闭'
            }
          }
        }
      }
    },

    nav: [
      { text: '首页', link: '/' },
      { text: '笔记', link: '/notes/' },
      { text: '博客', link: 'https://noirelaina.github.io/ashenwitch/' },
      { text: 'GitHub', link: 'https://github.com/NoirElaina' },
      { text: '关于', link: '/about' }
    ],

    sidebar: {
      '/notes/agents/': createTopicSidebar('agents', [
        {
                "text": "Agents",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ]
                ]
        },
        {
                "text": "AI 协作",
                "collapsed": true,
                "items": [
                        "product-spec-prompt.md",
                        "spec-driven-development.md",
                        "harness-engineering.md"
                ]
        },
        {
                "text": "Agent 地基",
                "collapsed": true,
                "items": [
                        "agent-main-loop.md",
                        "tool-calling-protocol.md",
                        "react-agent-runtime-control.md",
                        "context-memory.md",
                        "rag-vector-retrieval-basics.md",
                        "rag-chunking-strategy.md",
                        "rag-rerank-cross-encoder.md",
                        "rag-evaluation-metrics.md",
                        "mcp-practice.md"
                ]
        },
        {
                "text": "编排与协作",
                "collapsed": true,
                "items": [
                        "langgraph-workflow.md",
                        "multi-agent-collaboration.md",
                        "human-in-the-loop.md",
                        "agent-evaluation.md",
                        "a2a-protocol.md"
                ]
        },
        {
                "text": "协议参考",
                "collapsed": true,
                "items": [
                        "tooling-template.md",
                        "sse-streaming.md",
                        "mcp-protocol.md",
                        "mcp-vs-skills.md"
                ]
        }
]),

      '/notes/java-backend/': createTopicSidebar('java-backend', [
        {
                "text": "Java 后端",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ]
                ]
        },
        {
                "text": "Java 集合与流",
                "collapsed": true,
                "items": [
                        "java-stream.md",
                        "java-collections.md",
                        "hashmap-structure.md"
                ]
        },
        {
                "text": "Java 并发",
                "collapsed": true,
                "items": [
                        "java-thread-pools.md",
                        "threadlocal.md",
                        "synchronized.md",
                        "java-lock.md",
                        "java-concurrency.md"
                ]
        },
        {
                "text": "Java 设计模式",
                "collapsed": true,
                "items": [
                        "design-patterns.md"
                ]
        },
        {
                "text": "Spring 地基",
                "collapsed": true,
                "items": [
                        "spring-ioc-di.md",
                        "spring-aop.md",
                        "spring-boot-autoconfig.md",
                        "spring-bean-lifecycle.md",
                        "spring-mvc-request-flow.md",
                        "config-profiles.md"
                ]
        },
        {
                "text": "基础工程",
                "collapsed": true,
                "items": [
                        "spring-boot-template.md",
                        "layering-dto.md",
                        "api-design-template.md",
                        "bean-validation.md",
                        "exception-error-code.md",
                        "logging-trace-audit.md",
                        "maven-dependency-management.md",
                        "filter-interceptor.md",
                        "troubleshooting-template.md",
                        "jwt-auth.md"
                ]
        },
        {
                "text": "数据访问",
                "collapsed": true,
                "items": [
                        "mybatis-core.md",
                        "mybatis-xml-dynamic-sql.md",
                        "mybatis-plus.md",
                        "flyway.md"
                ]
        },
        {
                "text": "事务与一致性",
                "collapsed": true,
                "items": [
                        "transactional-rollback.md",
                        "transaction-propagation.md",
                        "transaction-failure-scenarios.md",
                        "transaction-outbox-side-effects.md",
                        "transfer-order-consistency-case.md"
                ]
        },
        {
                "text": "项目案例",
                "collapsed": true,
                "items": [
                        "product-detail-cache-case.md",
                        "user-login-auth-case.md",
                        "order-timeout-close.md"
                ]
        },
        {
                "text": "微服务组件",
                "collapsed": true,
                "items": [
                        "openfeign.md",
                        "protobuf.md",
                        "grpc.md",
                        "netty.md",
                        "nacos.md",
                        "sentinel.md"
                ]
        }
]),

      '/notes/mysql/': createTopicSidebar('mysql', [
        {
                "text": "MySQL",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ],
                        "mysql-engineering.md",
                        "mysql-basics.md",
                        "table-design.md",
                        "indexes-explain.md",
                        "index-principles-covering.md",
                        "transaction-isolation-mvcc.md",
                        "transactions-locks.md",
                        "slow-query-troubleshooting.md",
                        "mysql-java-backend.md",
                        "product-table-design.md",
                        "multi-table-join.md",
                        "mongodb-vs-mysql.md"
                ]
        }
]),

      '/notes/redis/': createTopicSidebar('redis', [
        {
                "text": "Redis",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ],
                        "cache-design.md",
                        "redis-basics.md",
                        "data-structures.md",
                        "cache-problems.md",
                        "cache-consistency.md",
                        "distributed-lock.md",
                        "distributed-lock-failover.md",
                        "redisson.md",
                        "redis-template-json.md"
                ]
        }
]),

      '/notes/rabbitmq/': createTopicSidebar('rabbitmq', [
        {
                "text": "RabbitMQ",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ],
                        "message-model.md",
                        "install-spring.md",
                        "transaction-after-commit.md",
                        "ack-confirm-mechanism.md",
                        "delay-queue.md",
                        "dead-letter-queue.md",
                        "message-idempotency.md",
                        "delayed-message-plugin.md",
                        "reliability-overview.md",
                        "producer-reliability.md",
                        "consumer-reliability.md",
                        "project-mq-usage.md"
                ]
        }
]),

      '/notes/git/': createTopicSidebar('git', [
        {
                "text": "Git",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ],
                        "getting-started.md",
                        "basic-commands.md",
                        "feature-merge-workflow.md",
                        "merge-strategies.md",
                        "branch-merged-check.md",
                        "merge-verification.md"
                ]
        }
]),

      '/notes/unreal/': createTopicSidebar('unreal', [
        {
                "text": "Unreal Engine",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ],
                        "gamemode-and-default-pawn.md",
                        "enhanced-input-system.md",
                        "character-and-components.md"
                ]
        }
]),

      '/notes/netty/': createTopicSidebar('netty', [
        {
                "text": "Netty",
                "items": [
                        [
                                "index.md",
                                "专题首页"
                        ],
                        "nio-basics.md",
                        "nio-selector.md",
                        "nio-boundary.md",
                        "nio-multithread.md",
                        "nio-io-models.md",
                        "bytebuffer.md"
                ]
        },
        {
                "text": "Netty 入门",
                "collapsed": true,
                "items": [
                        "netty-basics.md",
                        "netty-bytebuf.md"
                ]
        },
        {
                "text": "Netty 进阶",
                "collapsed": true,
                "items": [
                        "netty-advanced.md"
                ]
        },
        {
                "text": "优化与源码",
                "collapsed": true,
                "items": [
                        "netty-optimize.md"
                ]
        }
]),

      '/notes/': [
        {
          text: '笔记',
          items: [{ text: '笔记首页', link: '/notes/' }]
        },
        {
          text: '专题入口',
          items: [
            { text: 'Agents', link: '/notes/agents/' },
            { text: 'Java 后端', link: '/notes/java-backend/' },
            { text: 'Netty', link: '/notes/netty/' },
            { text: 'MySQL', link: '/notes/mysql/' },
            { text: 'Redis', link: '/notes/redis/' },
            { text: 'RabbitMQ', link: '/notes/rabbitmq/' },
            { text: 'Git', link: '/notes/git/' },
            { text: 'Unreal Engine', link: '/notes/unreal/' }
          ]
        }
      ]
    }
  }
})

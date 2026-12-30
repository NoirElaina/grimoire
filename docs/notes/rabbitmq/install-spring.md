---
title: RabbitMQ 安装配置与 Spring Boot 集成
sidebarTitle: 安装与 Spring 集成
---

# RabbitMQ 安装配置与 Spring Boot 集成

把 RabbitMQ 跑起来并不难，难的是把 Spring AMQP 里那一堆类（`ConnectionFactory`、`RabbitAdmin`、`RabbitTemplate`、`MessageConverter`、`SimpleRabbitListenerContainerFactory`、`Channel`）各自的职责和底层协作关系真正理顺——只有搞懂它们在底层怎么建连接、怎么复用信道、怎么序列化对象、怎么派发消费线程，线上遇到连接泄露、反序列化报错、消息堆积时才不会抓瞎。

## 本地部署与 vhost 逻辑隔离

开发阶段用 Docker Compose 拉起官方带 Web 管理插件的 `rabbitmq:4-management` 镜像最省事：

```yaml
services:
  rabbitmq:
    image: rabbitmq:4-management
    container_name: flashmart-rabbitmq
    hostname: flashmart-rabbitmq
    ports:
      - "5672:5672"
      - "15672:15672"
    environment:
      RABBITMQ_DEFAULT_USER: flashmart
      RABBITMQ_DEFAULT_PASS: flashmart123
      RABBITMQ_DEFAULT_VHOST: flashmart
    volumes:
      - rabbitmq-data:/var/lib/rabbitmq
    restart: unless-stopped

volumes:
  rabbitmq-data:
```

两个端口的底层协议完全不同，绝对不能混用：
- **`5672`**：**AMQP 0-9-1 二进制协议端口**，Spring Boot 客户端建立长连接、收发二进制帧走的是这个端口。
- **`15672`**：**HTTP REST 管理台端口**（浏览器访问 `http://localhost:15672`，账号 `flashmart / flashmart123`），底层由 RabbitMQ 的 `rabbitmq_management` 插件提供，绝不能填进 `spring.rabbitmq.port`。

### `vhost` 底层到底隔离了什么

`vhost`（Virtual Host）相当于 MySQL 里的 `database`。在 RabbitMQ 的 Erlang 节点内部，每一个 `vhost` 拥有完全独立的 Exchange 表、Queue 进程表、Binding 路由表以及用户权限表。不同环境或业务线拆分独立的 `vhost`，既避免同名队列互相覆盖，也能防止测试流量误删生产队列。

如果不用环境变量自动创建，可以通过 `rabbitmqctl`（通过 Erlang 分布式节点 RPC 与 Broker 通信的管理命令行）手动配置：

```bash
docker compose up -d
docker exec -it flashmart-rabbitmq rabbitmqctl add_vhost flashmart
docker exec -it flashmart-rabbitmq rabbitmqctl add_user flashmart flashmart123
# 三个正则分别授予：配置权限(建队列/交换机)、写权限(发消息)、读权限(消费)
docker exec -it flashmart-rabbitmq rabbitmqctl set_permissions -p flashmart flashmart ".*" ".*" ".*"

# 验证状态与列表
docker exec -it flashmart-rabbitmq rabbitmq-diagnostics status
docker exec -it flashmart-rabbitmq rabbitmqctl list_vhosts
docker exec -it flashmart-rabbitmq rabbitmqctl list_users
docker exec -it flashmart-rabbitmq rabbitmqctl list_permissions -p flashmart
docker exec -it flashmart-rabbitmq rabbitmqctl list_queues -p flashmart name messages consumers
```

生产环境四条红线：禁用默认 `guest/guest`（它默认只允许 `localhost` 登录）、不共用 `/` vhost、密码不进 Git、管理台 `15672` 不直接暴露公网。

## Spring AMQP 底层架构：核心类怎么协作

引入 `spring-boot-starter-amqp` 后，Spring Boot 自动装配会帮你组装出一整套分工明确的对象网络。在看具体配置代码前，先把这几个核心类吃透：

<NoteTree :nodes="[
  {
    name: 'CachingConnectionFactory（实现 ConnectionFactory）',
    tag: '底层通信与信道池',
    note: '默认采用 CHANNEL 缓存模式：全应用共享一条底层 TCP Connection，内部用 ConcurrentHashMap 缓存多条轻量级 AMQP Channel 复用，避免频繁 TCP 握手与端口耗尽'
  },
  {
    name: 'RabbitAdmin（实现 AmqpAdmin）',
    tag: '拓扑自动声明引擎',
    note: '注册了 ConnectionListener；当首次建立连接时，自动扫描 Spring 容器里所有 Exchange、Queue、Binding Bean，发 AMQP declare 帧到 Broker 完成创建'
  },
  {
    name: 'RabbitTemplate',
    tag: '生产者发送门面',
    note: '负责调用 MessageConverter 把 Java 对象转成二进制 Message，借用 Channel 执行 basic.publish，并承接 ConfirmCallback 与 ReturnsCallback'
  },
  {
    name: 'MessageConverter',
    tag: '序列化桥梁',
    note: '将业务 DTO 与 AMQP 的 byte[] payload + MessageProperties 双向互转（如 JacksonJsonMessageConverter）'
  },
  {
    name: 'SimpleRabbitListenerContainerFactory',
    tag: '消费者容器工厂',
    note: '为每个 @RabbitListener 方法创建 SimpleMessageListenerContainer，管理消费线程池、BlockingQueueConsumer 本地缓冲、prefetch 与 ACK 模式'
  }
]" />

### 底层原理：为什么 RabbitMQ 要区分 `Connection` 和 `Channel`？

在操作系统层面，每建立一条 TCP 连接（`Connection`）都要经历三次握手、分配内核 Socket 读写缓冲区、消耗文件描述符（FD），开启 TLS 时还要做非对称加密握手，开销极大。而 AMQP 协议在一条 TCP 连接上做了**多路复用（Multiplexing）**：每个 AMQP 数据帧（Frame）的头部都带有一个 16 位的 `channel_id`，多条逻辑信道（`Channel`）共用同一条 TCP 连接收发帧，互不干扰。

因此 `CachingConnectionFactory` 默认只维护一条长 `Connection`，业务线程每次发消息时从池里借一条 `Channel`，用完归还池中，既高并发又极省连接资源。

## 基础连接配置（`application.yml`）

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-amqp</artifactId>
</dependency>
```

```yaml
spring:
  rabbitmq:
    host: localhost
    port: 5672
    username: flashmart
    password: flashmart123
    virtual-host: flashmart
    publisher-confirm-type: correlated
    publisher-returns: true
    template:
      mandatory: true
    listener:
      simple:
        acknowledge-mode: manual
        prefetch: 10
        concurrency: 2
        max-concurrency: 8
        retry:
          enabled: false
```

这几项配置直接对应底层 AMQP 协议行为：
- **`publisher-confirm-type: correlated`**：在底层 Channel 创建时发送 AMQP `confirm.select` 帧，把信道切入发布确认模式，并通过 `CorrelationData` 把 Broker 异步回传的 `basic.ack` 帧和具体哪条业务消息关联起来。
- **`publisher-returns: true` + `template.mandatory: true`**：在 `basic.publish` 帧里把 `mandatory` 标志位置为 `1`。Broker 发现 Exchange 找不到匹配队列时，不会静默丢弃，而是回传一个 `basic.return` 帧触发 `ReturnsCallback`。
- **`acknowledge-mode: manual`**：告诉 `SimpleMessageListenerContainer` 不要自动替业务发 `basic.ack`，由业务代码拿到 `Channel` 后自己决定何时确认。
- **`prefetch: 10`**：通过 `basic.qos(prefetchCount=10)` 告诉 Broker：给这个消费者最多推送 10 条未确认消息就停手，等它 ACK 一条再补发一条。
- **`retry.enabled: false`**：关闭 Spring Retry 的消费端内存重试。内存中同步重试既会阻塞消费线程，又容易和手动 ACK 语义打架；生产里更推荐先把失败消息明确送进 DLQ，需要退避重试时再建独立的延迟重试队列。

## 拓扑声明：代码里的类分别做什么

先把所有名称收口到常量类 `RabbitNames`（`ORDER_EVENT_EXCHANGE`、`ORDER_DLX_EXCHANGE`、`ORDER_CREATED_QUEUE`、`ORDER_CREATED_DLQ`、`ORDER_CREATED_ROUTING_KEY`、`ORDER_CREATED_FAILED_ROUTING_KEY`），再用 Spring AMQP 提供的三个构造器类声明拓扑：

- **`ExchangeBuilder` / `DirectExchange`**：声明精确匹配路由键的交换机，`.durable(true)` 保证交换机元数据写入 Broker 磁盘（Mnesia），重启后不消失。
- **`QueueBuilder` / `Queue`**：声明持久化队列，`.deadLetterExchange(...)` 与 `.deadLetterRoutingKey(...)` 底层会在 `queue.declare` 帧的 `arguments` 字段里写入 `x-dead-letter-exchange` 和 `x-dead-letter-routing-key`。
- **`BindingBuilder` / `Binding`**：把 Exchange 和 Queue 绑定起来，发送 `queue.bind` 帧。

```java
@Configuration
public class RabbitTopologyConfig {

    @Bean
    public DirectExchange orderEventExchange() {
        return ExchangeBuilder
            .directExchange(RabbitNames.ORDER_EVENT_EXCHANGE)
            .durable(true)
            .build();
    }

    @Bean
    public DirectExchange orderDlxExchange() {
        return ExchangeBuilder
            .directExchange(RabbitNames.ORDER_DLX_EXCHANGE)
            .durable(true)
            .build();
    }

    @Bean
    public Queue orderCreatedQueue() {
        return QueueBuilder
            .durable(RabbitNames.ORDER_CREATED_QUEUE)
            .deadLetterExchange(RabbitNames.ORDER_DLX_EXCHANGE)
            .deadLetterRoutingKey(RabbitNames.ORDER_CREATED_FAILED_ROUTING_KEY)
            .build();
    }

    @Bean
    public Queue orderCreatedDlq() {
        return QueueBuilder
            .durable(RabbitNames.ORDER_CREATED_DLQ)
            .build();
    }

    @Bean
    public Binding orderCreatedBinding(Queue orderCreatedQueue, DirectExchange orderEventExchange) {
        return BindingBuilder.bind(orderCreatedQueue).to(orderEventExchange)
            .with(RabbitNames.ORDER_CREATED_ROUTING_KEY);
    }

    @Bean
    public Binding orderCreatedDlqBinding(Queue orderCreatedDlq, DirectExchange orderDlxExchange) {
        return BindingBuilder.bind(orderCreatedDlq).to(orderDlxExchange)
            .with(RabbitNames.ORDER_CREATED_FAILED_ROUTING_KEY);
    }
}
```

::: warning 为什么改了队列参数启动会报错？
RabbitMQ 协议规定 `queue.declare` 是**幂等但不允许变更属性**的。如果 Broker 里已经存在同名队列，但你后来在代码里新加了 `deadLetterExchange` 或改了 TTL，`RabbitAdmin` 声明时 Broker 会直接返回 `406 PRECONDITION_FAILED` 并关闭 Channel。所以不要在管理台手建一套、代码里又声明一套；开发环境可删队列重建，生产环境需建新队列平滑迁移。
:::

## JSON 消息转换器：底层是怎么还原 Java 类型的

`RabbitTemplate` 默认使用的是 `SimpleMessageConverter`，它把 Java 对象走 `ObjectOutputStream` 序列化成 JDK 二进制字节流——不仅在管理台完全不可读、跨语言无法消费，还存在著名的 Java 反序列化 RCE 安全漏洞。

换成 JSON 转换器后，发送端会把 DTO 序列化成 UTF-8 JSON 字节数组，并自动在 AMQP 消息头里写入两个关键属性：
- `content_type: application/json`
- `__TypeId__: org.example.flashmart.OrderCreatedEvent`（由内部的 `DefaultJacksonJavaTypeMapper` 写入，消费端据此知道要把 JSON 反序列化成哪个具体 Java 类）。

注意 **Spring Boot 4（Jackson 3）** 与 **Spring Boot 3（Jackson 2）** 的核心类变化：

::: code-group
```java [Spring Boot 4 / Spring AMQP 4]
import org.springframework.amqp.support.converter.JacksonJsonMessageConverter;
import org.springframework.amqp.support.converter.MessageConverter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import tools.jackson.databind.json.JsonMapper;

@Configuration
public class RabbitMessageConfig {

    @Bean
    public MessageConverter messageConverter(JsonMapper jsonMapper) {
        // 第二个参数是反序列化白名单包前缀，防止恶意 __TypeId__ 注入反序列化危险类
        return new JacksonJsonMessageConverter(jsonMapper, "org.example.flashmart");
    }
}
```

```java [Spring Boot 3 / Spring AMQP 3]
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.amqp.support.converter.Jackson2JsonMessageConverter;
import org.springframework.amqp.support.converter.MessageConverter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class RabbitMessageConfig {

    @Bean
    public MessageConverter messageConverter(ObjectMapper objectMapper) {
        return new Jackson2JsonMessageConverter(objectMapper);
    }
}
```
:::

- **`JsonMapper`（Jackson 3） / `ObjectMapper`（Jackson 2）**：Spring Boot 自动装配好的全局 JSON 映射器，已注册 `JavaTimeModule`（支持 `LocalDateTime`）。
- **`JacksonJsonMessageConverter` / `Jackson2JsonMessageConverter`**：实现 `MessageConverter` 接口，负责双向转换并校验受信任包名。消息体务必用独立的 DTO/Record，绝不要直接传数据库 Entity（容易因为懒加载代理对象或循环引用导致序列化炸掉）。

## 消费端容器工厂与底层消费线程模型

当你在方法上标了 `@RabbitListener(queues = ...)`，Spring 并不会自己去写 `while(true)` 拉消息，而是由 **`SimpleRabbitListenerContainerFactory`** 构建出一个 **`SimpleMessageListenerContainer`**。

它在底层的运行机制是：**推送 + 本地阻塞队列解耦**：
1. 每个并发消费者（由 `concurrentConsumers` 控制初始数量，`maxConcurrentConsumers` 控制高负载自动扩容上限）持有一个独立的 AMQP `Channel` 和一个 **`BlockingQueueConsumer`**。
2. RabbitMQ Java Client 的 IO 线程从 TCP Socket 收到 Broker 推送的 `basic.deliver` 帧后，立刻塞进 `BlockingQueueConsumer` 内部的本地 `LinkedBlockingQueue`（容量上限就是 `prefetchCount`），绝不在 IO 线程里直接跑业务代码。
3. Spring 管理的消费者工作线程从这个本地 `LinkedBlockingQueue` 里 `poll` 出消息，先用 `MessageConverter` 反序列化成 `OrderCreatedEvent`，再反射调用你的 `@RabbitListener` 方法。

```java
@Configuration
public class RabbitListenerConfig {

    @Bean
    public SimpleRabbitListenerContainerFactory rabbitListenerContainerFactory(
            SimpleRabbitListenerContainerFactoryConfigurer configurer,
            ConnectionFactory connectionFactory,
            MessageConverter messageConverter) {
        SimpleRabbitListenerContainerFactory factory = new SimpleRabbitListenerContainerFactory();
        // 先应用 application.yml 中的默认配置，再做代码级精细覆盖
        configurer.configure(factory, connectionFactory);
        factory.setMessageConverter(messageConverter);
        factory.setAcknowledgeMode(AcknowledgeMode.MANUAL);
        factory.setPrefetchCount(10);
        factory.setConcurrentConsumers(2);
        factory.setMaxConcurrentConsumers(8);
        return factory;
    }
}
```

这里的 **`SimpleRabbitListenerContainerFactoryConfigurer`** 是 Spring Boot 自动装配提供的辅助类，作用是把 `application.yml` 里已经配好的超时、重试、监控等属性先灌进 `factory`，避免手写 Bean 时把 yml 配置全覆盖丢了。

调并发前先看清瓶颈：消费慢但数据库扛得住时可以加 `concurrency`；如果数据库已经高负载，盲目加并发只会打爆连接池；强顺序消息绝不能多消费者并发抢；外部接口慢应先加超时与限流。

## 生产者双确认与消费端分层落地

### 生产者回调配置（`RabbitTemplate` + `CorrelationData` + `MessageProperties`）

```java
@Configuration
public class RabbitTemplateConfig {

    @Bean
    public RabbitTemplate rabbitTemplate(ConnectionFactory connectionFactory,
                                         MessageConverter messageConverter) {
        RabbitTemplate template = new RabbitTemplate(connectionFactory);
        template.setMessageConverter(messageConverter);
        template.setMandatory(true);

        // ConfirmCallback：Broker 收到消息（持久化队列落盘后）异步回调
        template.setConfirmCallback((correlationData, ack, cause) -> {
            String messageId = correlationData == null ? null : correlationData.getId();
            if (ack) {
                log.info("rabbit confirm success, messageId={}", messageId);
                return;
            }
            log.warn("rabbit confirm failed, messageId={}, cause={}", messageId, cause);
        });

        // ReturnsCallback：消息到了 Exchange 但没有任何 Queue 匹配时回调（returned 封装了原消息、replyCode、replyText）
        template.setReturnsCallback(returned -> log.warn(
            "rabbit returned, exchange={}, routingKey={}, replyCode={}, replyText={}",
            returned.getExchange(), returned.getRoutingKey(),
            returned.getReplyCode(), returned.getReplyText()
        ));
        return template;
    }
}
```

发送时，我们通过 **`MessagePostProcessor`** Lambda 回调在消息发出前修改底层的 **`MessageProperties`**（AMQP 协议头），写入全局唯一的 `messageId` 和业务追踪 Header，并传入 **`CorrelationData`** 对象：

```java
public record OrderCreatedEvent(Long orderId, Long userId, BigDecimal amount, LocalDateTime occurredAt) {}

@Service
public class OrderEventPublisher {
    private final RabbitTemplate rabbitTemplate;

    public OrderEventPublisher(RabbitTemplate rabbitTemplate) {
        this.rabbitTemplate = rabbitTemplate;
    }

    public void publishOrderCreated(OrderCreatedEvent event) {
        String messageId = UUID.randomUUID().toString();
        // CorrelationData 内部维护了一个 CompletableFuture<Confirm>，把本地发布和 Broker 异步 Confirm 绑定在一起
        CorrelationData correlationData = new CorrelationData(messageId);

        rabbitTemplate.convertAndSend(
            RabbitNames.ORDER_EVENT_EXCHANGE,
            RabbitNames.ORDER_CREATED_ROUTING_KEY,
            event,
            message -> {
                MessageProperties properties = message.getMessageProperties();
                properties.setMessageId(messageId);
                properties.setHeader("eventType", "ORDER_CREATED");
                properties.setHeader("aggregateId", event.orderId().toString());
                return message;
            },
            correlationData
        );
    }
}
```

在业务 Service 中，切忌在 `@Transactional` 方法体中间直接调 `publishOrderCreated`，而应利用 `TransactionSynchronizationManager` 注册 `afterCommit()` 回调确保事务提交后再发（核心交易进一步升级为 Outbox 本地消息表，详述见 [Spring 事务同步与 MQ](/notes/rabbitmq/transaction-after-commit)）。

### 消费者分层（`Message` + `Channel` + 幂等 Service）

消费端把协议处理和数据库事务拆开：
- **`Message`（`org.springframework.amqp.core.Message`）**：封装了原始字节数组 `body` 和 `MessageProperties`（里面有当前信道单调递增的 `deliveryTag` 和生产者写入的 `messageId`）。
- **`Channel`（`com.rabbitmq.client.Channel`）**：RabbitMQ 原生 Java 客户端的信道接口，负责发送 `basicAck`（确认删除）和 `basicNack`（拒绝消息）。

```java
@Component
public class OrderCreatedListener {

    @RabbitListener(queues = RabbitNames.ORDER_CREATED_QUEUE)
    public void handle(OrderCreatedEvent event, Message message, Channel channel) throws IOException {
        long deliveryTag = message.getMessageProperties().getDeliveryTag();
        String messageId = message.getMessageProperties().getMessageId();

        try {
            // 调用带 @Transactional 的 Service，返回即代表事务已 COMMIT
            orderCreatedConsumerService.handle(event, messageId);
            channel.basicAck(deliveryTag, false);
        } catch (DuplicateMessageException exception) {
            log.info("duplicate message ignored, messageId={}", messageId);
            channel.basicAck(deliveryTag, false);
        } catch (Exception exception) {
            log.error("consume order created failed, messageId={}", messageId, exception);
            // requeue=false：拒绝回原队列，按队列 DLX 配置转入 flashmart.order.created.dlq
            channel.basicNack(deliveryTag, false, false);
        }
    }
}
```

消费端幂等防线优先级为 **数据库业务唯一约束 > 消费日志表 > Redis 短期去重**。消费日志表通过 `(message_id, consumer_name)` 联合唯一索引拦截并发重投，配合业务表唯一索引（如 `uk_coupon_order(order_id, coupon_type)`）守住最终一致性：

```sql
create table mq_consume_log (
    id bigint primary key,
    message_id varchar(64) not null,
    consumer_name varchar(128) not null,
    status tinyint not null,
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_message_consumer(message_id, consumer_name)
);
```

## 联调排障速查表

| 常见现象 | 底层原因与优先排查项 |
| :--- | :--- |
| 应用连不上 Broker | 误填了管理台端口 `15672`（应连 `5672`）、`virtual-host` 拼错或该用户无对应 vhost 权限 |
| 消息发出但队列里没数据 | Exchange / Routing Key / Binding 不匹配，检查 `mandatory` 是否开启、`ReturnsCallback` 是否报 `NO_ROUTE` |
| 消费者疯狂循环报错 | 误写 `basicNack(..., true)` 导致无限 `requeue`，或未配置 DLQ 且自动重试与手动 ACK 冲突 |
| 管理台 `Unacked` 居高不下 | 业务代码漏调 `basicAck`、下游接口超时卡死消费线程、`prefetch` 设得过大 |
| JSON 反序列化抛安全或类型异常 | 生产与消费端 converter 版本不一致（Boot 3 vs 4）、`JacksonJsonMessageConverter` 漏配信任包名、直接发了 Entity |

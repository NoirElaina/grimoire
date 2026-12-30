---
title: Spring IoC 与依赖注入
sidebarTitle: Spring IoC / DI
---

# Spring IoC 与依赖注入

学习 Spring 时，很多人的第一反应是去背 `@Component`、`@Autowired`、`@Bean` 这些注解的用法。但真正支撑起整个 Spring 生态的并不是注解语法，而是容器回答的三个底层问题：**对象由谁创建、依赖由谁装配、生命周期由谁托管**。搞懂了 `BeanDefinition`、`BeanFactory` 与 `ApplicationContext` 的分层、容器启动核心 `refresh()` 以及两个后置处理器扩展点，Spring 的上层能力就会从“黑盒魔法”变成清晰的工程结构。

## 控制反转（IoC）与依赖注入（DI）

**IoC（Inversion of Control，控制反转）**是一种设计思想：在传统代码里，业务类需要自己 `new` 出所依赖的对象，控制权握在业务类手里；引入 IoC 后，对象的创建与依赖关系的组装权被反转交给了外部容器。**DI（Dependency Injection，依赖注入）**则是 IoC 最主流的落地手段——业务类只需声明“我需要什么依赖”，由容器在运行期将合适的实例注入进来。

对比两种写法就能直观看到差别。传统硬编码 `private final OrderMapper orderMapper = new OrderMapper();` 会把业务类死死绑在具体实现上，既没法在单元测试里替换成 Mock 对象，也没法统一接管事务、代理与资源销毁。改成 Spring 的构造器注入后，业务类变得极其干净：

```java
@Service
public class OrderService {

    private final OrderMapper orderMapper;

    public OrderService(OrderMapper orderMapper) {
        this.orderMapper = orderMapper;
    }
}
```

`OrderService` 不再关心 `OrderMapper` 是怎么生成的、底层是不是动态代理、连接池怎么配，它只依赖接口契约，其余全部交给容器编排。

## `BeanDefinition`：先有“图纸”，再有 Bean 实例

Spring 容器并不是一上来就疯狂 `new` 对象，而是把“解析配置”和“实例化对象”拆成了两个阶段。无论你是用 `@Component` 包扫描、`@Bean` 工厂方法，还是传统的 XML 配置，Spring 都会先把每个 Bean 抽象成一份元数据描述——**`BeanDefinition`**，注册进 `BeanDefinitionRegistry`（底层是一张 `ConcurrentHashMap<String, BeanDefinition>`）。

| `BeanDefinition` 核心属性 | 承载的元数据含义 |
| --- | --- |
| `beanClassName` | Bean 的全限定类名 |
| `scope` | 作用域（`singleton`、`prototype`、`request`、`session` 等） |
| `lazyInit` | 是否延迟到首次 `getBean()` 时才实例化 |
| `dependsOn` | 声明必须先于当前 Bean 初始化的依赖 Bean |
| `autowireMode` | 自动装配模式 |
| `initMethodName` / `destroyMethodName` | 初始化与销毁回调方法名 |
| `primary` | 同类型多实现时是否作为首选 Bean |

正因为**先有 `BeanDefinition` 图纸，后有 Bean 实例**，Spring 才能在对象真正诞生之前，留出 `BeanFactoryPostProcessor` 这个黄金扩展点，让框架（如占位符替换、MyBatis Mapper 扫描注册、Spring Boot 自动装配）在图纸阶段就把定义改写完毕。

## `BeanFactory` 与 `ApplicationContext`

Spring 容器体系有两个核心接口，理解它们的职责边界很重要：

| 对比维度 | `BeanFactory` | `ApplicationContext` |
| --- | --- | --- |
| 架构定位 | 最底层的基础容器接口，面向框架内部 | `BeanFactory` 的子接口，面向开发者的完整应用容器 |
| 单例加载时机 | 默认懒加载，调用 `getBean()` 时才实例化 | 容器启动阶段（`refresh()`）预实例化所有非懒加载单例 |
| 扩展能力 | 仅提供基础的 Bean 注册、获取与依赖解析 | 集成事件发布、国际化 `MessageSource`、统一资源加载、自动扫描并注册各类后置处理器 |

在实际项目中，我们打交道的几乎都是 `ApplicationContext` 的具体实现，比如纯注解场景下的 `AnnotationConfigApplicationContext`，以及 Spring Boot Web 项目里的 `AnnotationConfigServletWebServerApplicationContext`。不过在内部实现上，`ApplicationContext` 依然通过组合委托了一个 `DefaultListableBeanFactory` 来完成最核心的 `BeanDefinition` 注册与 Bean 创建工作。

## 容器启动主干：`AbstractApplicationContext.refresh()`

整个 Spring 容器的启动过程被固化在 `AbstractApplicationContext.refresh()` 这个经典模板方法里。理顺它的执行顺序，尤其是**后置处理器的执行与注册时机**，就打通了 Spring 源码的任督二脉：

<NoteFlow :steps="[
  {
    title: '1. 准备与创建工厂',
    tag: 'prepareRefresh / obtainFreshBeanFactory / prepareBeanFactory',
    desc: '记录启动时间、校验必要环境变量，创建并初始化底层 DefaultListableBeanFactory（设置类加载器、SpEL 解析器、忽略自动装配的 Aware 接口等）。'
  },
  {
    title: '2. 执行 BeanFactoryPostProcessor',
    tag: 'invokeBeanFactoryPostProcessors',
    desc: '在任何业务 Bean 实例化之前，修改或补充 BeanDefinition。最核心的 ConfigurationClassPostProcessor 在此解析 @Configuration、@ComponentScan、@Import 和 @Bean，完成绝大多数图纸的加载。'
  },
  {
    title: '3. 注册 BeanPostProcessor',
    tag: 'registerBeanPostProcessors',
    desc: '实例化并按优先级（PriorityOrdered / Ordered）注册所有 BeanPostProcessor（如负责 @Autowired、@PostConstruct、AOP 代理的处理器），注意此时只是注册，尚未作用于业务 Bean。'
  },
  {
    title: '4. 初始化基础设施与内嵌容器',
    tag: 'initMessageSource / EventMulticaster / onRefresh / registerListeners',
    desc: '依次初始化国际化组件、事件广播器、执行子类扩展点 onRefresh()（Spring Boot 在此创建并启动内嵌 Tomcat/Jetty），并注册事件监听器。'
  },
  {
    title: '5. 批量实例化单例并收尾',
    tag: 'finishBeanFactoryInitialization / finishRefresh',
    desc: '遍历所有非懒加载的单例 BeanDefinition 逐一创建完整实例（触发之前注册好的 BeanPostProcessor），全部就绪后发布 ContextRefreshedEvent。'
  }
]" />

单个 Bean 在第 5 步中经历的实例化、属性填充、初始化与循环依赖解耦，详见 [Spring Bean 生命周期与循环依赖](/notes/java-backend/spring-bean-lifecycle)。

## 两大扩展点：`BeanFactoryPostProcessor` 与 `BeanPostProcessor`

Spring 之所以能长出如此庞大的生态，全靠这两个名字相近、但作用阶段截然不同的后置处理器：

| 扩展点接口 | 作用对象 | 介入时机 | 框架内置代表实现 |
| --- | --- | --- | --- |
| `BeanFactoryPostProcessor` | `BeanDefinition`（图纸） | 业务 Bean 实例化**之前**，可增删改元数据 | `ConfigurationClassPostProcessor`（解析配置类与扫描）、`PropertySourcesPlaceholderConfigurer`（解析 `${...}` 占位符） |
| `BeanPostProcessor` | Bean 实例（成品/半成品） | 业务 Bean 实例化与初始化**前后**，可注入属性或替换为代理对象 | `AutowiredAnnotationBeanPostProcessor`（处理 `@Autowired`）、`CommonAnnotationBeanPostProcessor`（处理 `@PostConstruct` / `@Resource`）、`AbstractAutoProxyCreator`（织入 AOP 代理） |

一句话区分两者：**`BeanFactoryPostProcessor` 改的是“图纸怎么画”，`BeanPostProcessor` 改的是“对象造出来之后怎么加工”。**

## Bean 声明、Full/Lite 代理模式与注入规范

在业务代码里，Spring 提供了语义分层的派生注解：`@Component` 是通用组件基注解；`@Service` 标识业务逻辑层；`@Repository` 标识持久层，且会被 `PersistenceExceptionTranslationPostProcessor` 识别以附带数据访问异常转译能力；`@Controller` 与 `@RestController`（组合了 `@ResponseBody`）标识 Web 控制器层；`@Configuration` 与 `@Bean` 则用于集中装配配置类与第三方组件。日常开发应严格按分层语义标注，不要图省事满屏 `@Component`。

当配置类里一个 `@Bean` 方法直接调用另一个 `@Bean` 方法时，就会牵出一个经典的底层机制——**`@Configuration` 的 Full 模式与 Lite 模式**：

```java
@Configuration // 默认 proxyBeanMethods = true，即 Full 模式
public class AppConfig {

    @Bean
    public A a() {
        return new A();
    }

    @Bean
    public B b() {
        return new B(a()); // 调用另一个 @Bean 方法
    }
}
```

在默认 Full 模式下，Spring 会在启动期用 **CGLIB** 为 `AppConfig` 生成增强子类代理。当 `b()` 内部调用 `a()` 时，方法调用会被 `BeanMethodInterceptor` 拦截：如果容器里已经存在名为 `a` 的单例 Bean，直接返回容器里的实例，绝不会重复 `new A()`。相反，如果你把 `@Bean` 写在普通 `@Component` 类里，或者显式声明 `@Configuration(proxyBeanMethods = false)`（Lite 模式），Spring 就不会为其生成 CGLIB 代理，此时 `a()` 就是一次纯粹的普通 Java 方法调用，每次都会 `new` 出全新对象。Spring Boot 2.2+ 在大量内置自动配置类里主动开启 `proxyBeanMethods = false`，正是为了在不需要方法间互调时省去 CGLIB 代理的启动耗时与内存开销。

对于第三方库对象或需要复杂组装逻辑的组件（例如定制序列化器的 `RedisTemplate`、`RabbitTemplate`、`ObjectMapper`、线程池、第三方 SDK Client），统一用 `@Bean` 集中配置：

```java
@Configuration
public class RedisConfig {

    @Bean
    public RedisTemplate<String, Object> redisTemplate(RedisConnectionFactory connectionFactory,
                                                       ObjectMapper objectMapper) {
        RedisTemplate<String, Object> template = new RedisTemplate<>();
        template.setConnectionFactory(connectionFactory);
        template.setKeySerializer(new StringRedisSerializer());
        template.setHashKeySerializer(new StringRedisSerializer());
        template.setValueSerializer(new GenericJackson2JsonRedisSerializer(objectMapper));
        template.setHashValueSerializer(new GenericJackson2JsonRedisSerializer(objectMapper));
        template.afterPropertiesSet();
        return template;
    }
}
```

在业务类内部声明依赖时，**强烈推荐构造器注入，避免字段注入（`@Autowired` 贴在字段上）**。构造器注入能让依赖字段声明为 `final` 保持不可变、在容器启动期就暴露缺失依赖或循环依赖、脱离 Spring 容器也能在单元测试里直接 `new` 出来传入 Mock 对象，且避免了反射直接修改私有字段的隐患。当类只有一个构造器时，`@Autowired` 可以省略。底层 `AutowiredAnnotationBeanPostProcessor` 在解析候选 Bean 时，遵循 **按类型匹配（`byType`） → `@Primary` / `@Qualifier` 筛选 → 按参数/字段名匹配** 的顺序。

## 多实现消歧、作用域陷阱与条件装配

如果同一个接口（例如 `PaymentClient`）在容器里有 `alipayClient` 和 `wechatPayClient` 两个实现，直接按类型注入会抛出 `NoUniqueBeanDefinitionException`。除了用 `@Qualifier("alipayClient")` 精准指定或在明确存在默认实现时标注 `@Primary` 之外，面对多渠道、多策略业务，最优雅的写法是直接注入一个 `Map<String, PaymentClient>`——Spring 会自动把该类型的所有 Bean 以 `beanName -> Bean 实例` 的形式打包注入：

```java
@Service
public class PayRouter {

    private final Map<String, PaymentClient> paymentClientMap;

    public PayRouter(Map<String, PaymentClient> paymentClientMap) {
        this.paymentClientMap = paymentClientMap;
    }

    public PaymentClient getClient(String channel) {
        PaymentClient client = paymentClientMap.get(channel + "PaymentClient");
        if (client == null) {
            throw new BizException(ErrorCode.PAY_CHANNEL_NOT_SUPPORTED);
        }
        return client;
    }
}
```

关于作用域，Spring 默认全部是 `singleton`（整个容器共享一个实例），此外还有 `prototype`（每次 `getBean` 建新实例）以及 Web 环境下的 `request` / `session`。正因为 Service、Controller、Mapper 都是单例，**严禁在单例 Bean 中用普通成员变量保存用户请求态或临时业务数据**（例如 `private Long currentUserId;`），并发请求进来瞬间就会互相污染。另一个容易踩的坑是**单例 Bean 直接注入 `prototype` Bean**：由于依赖注入只在单例创建时执行一次，拿到的 `prototype` 实例其实被永久固定下来了。若确实需要每次调用获取全新实例，应当注入 `ObjectProvider<T>`（调用 `getObject()`）或使用 `@Lookup` 方法注入。

对于启动初始化和优雅销毁，轻量级的 Bean 级初始化可以用 `@PostConstruct`，应用全部就绪后的全局预热（如加载热点配置）优先实现 `ApplicationRunner` 或 `CommandLineRunner`，需要精细控制多组件启停顺序则实现 `SmartLifecycle`；第三方资源（如 `RedissonClient`、连接池）记得在 `@Bean(destroyMethod = "shutdown")` 中显式声明销毁方法。同时切忌在初始化钩子里执行耗时极长或不可控的外部 RPC，否则会直接卡死应用启动。

在多环境开关与自动装配场景中，条件注解（如 `@ConditionalOnProperty(prefix = "flashmart.pay", name = "enabled", havingValue = "true")`）非常实用，可以让本地开发跳过真实的第三方支付客户端创建，但在业务代码里不要把条件嵌套藏得过深，以免排查时找不到某个 Bean 为何凭空消失。

## 常见 Bean 装配报错与排查路径

遇到容器启动失败，根据异常类型可以立刻锁定排查方向：

| 常见异常 | 核心原因 | 优先排查点 |
| --- | --- | --- |
| `NoSuchBeanDefinitionException` | 容器里找不到目标类型的 Bean | 是否漏加 `@Service`/`@Bean`、类是否在启动类包扫描路径外、`@ConditionalOnXxx` 条件是否未满足 |
| `NoUniqueBeanDefinitionException` | 找到多个同类型候选 Bean 且无法抉择 | 补充 `@Qualifier`、`@Primary`，或改为注入 `List<T>` / `Map<String, T>` |
| `BeanCurrentlyInCreationException` | 出现无法解开的循环依赖（如构造器互依） | 检查依赖闭环，通过拆出公共组件或事件解耦打破循环 |
| `UnsatisfiedDependencyException` | 依赖链上的某个上游 Bean 创建失败 | 顺着异常堆栈往下找最底层的 `Caused by`，真正的根因通常藏在最下面 |

最后补充一句工程设计心得：如果两个 Service 互相依赖导致启动报错，不要试图改成字段注入去依赖容器缓存“绕过去”。循环依赖本质上是领域边界划分不清的信号，把公共逻辑抽到第三方的 Domain Service 或改用事件发布解耦，才是治本之道。

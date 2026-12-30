---
title: Spring Boot 自动配置
sidebarTitle: 自动配置
---

# Spring Boot 自动配置

很多人刚接触 Spring Boot 时，觉得只要在 `pom.xml` 里加一个 starter 依赖，数据源、Redis、Web MVC 就能自动跑起来，像变魔术一样。其实自动配置底层没有任何魔法，它的本质就两句话：**约定优于配置 + 条件装配**——引入了什么依赖、满足了什么配置条件，就自动帮你注册默认 Bean；只要你自己定义了，它就立刻退让。

## 入口链路：从 `@SpringBootApplication` 到 `AutoConfigurationImportSelector`

一切从启动类上的 `@SpringBootApplication` 开始。它本身是一个组合注解，核心拆开只有三个部分：

- **`@SpringBootConfiguration`**：本质就是 `@Configuration`，标记主启动类本身是一个配置类。
- **`@ComponentScan`**：默认扫描启动类所在包及其所有子包下的 `@Component` 派生类。
- **`@EnableAutoConfiguration`**：真正触发自动配置的总开关。

点进 `@EnableAutoConfiguration`，最关键的是两行元注解：`@AutoConfigurationPackage`（记录主启动类所在包路径，供 MyBatis、JPA 等组件扫描实体）和 **`@Import(AutoConfigurationImportSelector.class)`**。

当 `@Import` 导入一个 `ImportSelector` 实现类时，Spring 容器在解析配置类阶段会回调它的 `selectImports(AnnotationMetadata)` 方法，把返回的全限定类名数组当作配置类批量注册进容器。而 `AutoConfigurationImportSelector` 实现的是更特殊的 **`DeferredImportSelector`（延迟导入选择器）**，它保证了**所有用户自定义的 `@Configuration` 与 `@Bean` 都先解析注册完，最后才执行自动配置类的导入**。正是这个先后时序，才让后文的 `@ConditionalOnMissingBean` 能够准确感知“用户是否已经自己定义过同名或同类型 Bean”。

把自动配置在容器启动中的完整介入时机串起来看，主干流程如下：

<NoteFlow :steps="[
  {
    title: '1. 创建并准备上下文',
    tag: 'SpringApplication.run()',
    desc: '创建 AnnotationConfigServletWebServerApplicationContext，并将 @SpringBootApplication 主启动类作为 BeanDefinition 注册进容器。'
  },
  {
    title: '2. 优先解析用户配置类',
    tag: 'ConfigurationClassPostProcessor',
    desc: '在 invokeBeanFactoryPostProcessors() 阶段，先扫描并注册用户代码中的所有 @Component、@Configuration 和 @Bean；遇到 DeferredImportSelector 时先暂存不执行。'
  },
  {
    title: '3. 延迟触发自动配置筛选',
    tag: 'getAutoConfigurationEntry()',
    desc: '用户配置全部处理完毕后，回调 AutoConfigurationImportSelector：从 META-INF 读取所有 jar 包声明的候选自动配置类，去重，按 @AutoConfigureBefore / After / Order 排序，并通过 AutoConfigurationImportFilter（如 OnClassCondition）提前过滤。'
  },
  {
    title: '4. 注册生效的配置类并实例化 Bean',
    tag: 'finishBeanFactoryInitialization()',
    desc: '仅将通过全部 @Conditional 条件的自动配置类注册为 BeanDefinition，随后按正常生命周期批量实例化所有非懒加载单例 Bean。'
  }
]" />

关于 `ConfigurationClassPostProcessor` 与 `refresh()` 的完整容器启动主干，可以结合 [Spring IoC 与依赖注入](/notes/java-backend/spring-ioc-di) 对照阅读。

## 候选配置类的发现机制：Spring Boot 2.x 与 3.x 的演进

`AutoConfigurationImportSelector` 是如何知道当前 classpath 里有哪些 jar 包提供了自动配置类的？不同大版本读取的文件路径发生了演进：

- **Spring Boot 2.x**：通过 `SpringFactoriesLoader` 扫描所有 jar 包下的 `META-INF/spring.factories`，读取 `org.springframework.boot.autoconfigure.EnableAutoConfiguration` 这个 key 下用逗号分隔的所有配置类名。
- **Spring Boot 3.x（Spring 6+）**：改为通过 `ImportCandidates.load(...)` 读取专用文件 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`，文件内容极其清爽，每行直接写一个配置类的全限定名。

之所以做这次拆分，是因为过去所有扩展点（`EnvironmentPostProcessor`、`ApplicationContextInitializer`、`ApplicationListener`、自动配置等）全都混在同一个 `spring.factories` 属性文件里，既难维护又不利于按需加载和 AOT 静态分析。需要注意的是，Spring Boot 3.x 里非自动配置类的其他扩展点依然沿用 `spring.factories`，只有自动配置列表迁到了 `AutoConfiguration.imports`。

## `@Conditional` 条件装配：依赖驱动与用户优先

扫描出上百个候选自动配置类后，绝大部分都会被 `@Conditional` 家族直接拦在门外，只有真正满足运行环境的配置类才会生效。

| 条件注解 | 触发条件 | 典型工程用途 |
| --- | --- | --- |
| `@ConditionalOnClass` | classpath 中存在指定类 | 仅当引入了对应 jar 依赖时才生效 |
| `@ConditionalOnMissingClass` | classpath 中不存在指定类 | 依赖缺失时的降级或反向装配 |
| `@ConditionalOnBean` | 容器中已存在指定 Bean | 强依赖前置组件注册成功 |
| `@ConditionalOnMissingBean` | 容器中尚不存在指定 Bean | **用户优先**：用户没自定义才提供默认实现 |
| `@ConditionalOnProperty` | 配置文件中的指定属性匹配期望值 | 功能总开关或多实现切换（支持 `prefix`、`name`、`havingValue`、`matchIfMissing`） |
| `@ConditionalOnSingleCandidate` | 容器中存在且仅存在一个指定类型的候选 Bean（或存在 `@Primary`） | 如 `DataSource` 唯一确定时装配 `SqlSessionFactory` |
| `@ConditionalOnWebApplication` | 当前为 Servlet/Reactive Web 应用 | Web MVC、Tomcat 等专属配置 |
| `@ConditionalOnResource` | classpath 下存在指定资源文件 | 配置文件或模板存在时生效 |

多个条件注解叠加在同一个类或方法上时，默认是 **AND（全满足）** 关系。这里有两个极其关键的底层细节值得深挖：

第一，**为什么 `@ConditionalOnClass` 写在类上不会在缺少依赖时直接抛出 `ClassNotFoundException`？** 它的底层条件评估器 `OnClassCondition` 并不会傻乎乎地直接触发 JVM 加载目标配置类，而是基于 **ASM 读取 `.class` 字节码中的注解元数据**，再配合安全的类存在性检查来判断条件。如果在元数据阶段就判定条件不满足，Spring 根本不会去加载这个自动配置类本身，从而安全避开缺类崩溃。

第二，**`@ConditionalOnMissingBean` 为什么能做到“你配了我就不插手”？** 例如数据源自动配置：

```java
@Bean
@ConditionalOnMissingBean(DataSource.class)
public DataSource defaultDataSource(DataSourceProperties properties) {
    return properties.initializeDataSourceBuilder().type(HikariDataSource.class).build();
}
```

正因为 `DeferredImportSelector` 把自动配置的解析推迟到了用户配置之后，当容器走到这个方法时，用户自己写的 `@Bean DataSource` 早已注册进 `BeanDefinitionRegistry`，条件自然评估为 `false`，默认数据源自动让位。

把这些套路合在一起，就能看懂标准自动配置类（以 `MybatisAutoConfiguration` 为例）的经典骨架：`@AutoConfiguration` 声明自动配置身份（Spring Boot 3 组合注解，默认 `proxyBeanMethods = false` 避免无谓的 CGLIB 代理开销） → `@ConditionalOnClass` 守门 → `@ConditionalOnSingleCandidate(DataSource.class)` 确认数据源就绪 → `@EnableConfigurationProperties(MybatisProperties.class)` 绑定外部配置 → `@AutoConfigureAfter(DataSourceAutoConfiguration.class)` 保证在数据源自动配置之后执行 → 内部每个 `@Bean` 方法贴上 `@ConditionalOnMissingBean`。注意 `@AutoConfigureAfter`、`@AutoConfigureBefore` 和 `@AutoConfigureOrder` **只用来控制自动配置类彼此之间的相对顺序**，无法改变用户自定义 `@Configuration` 永远先执行的事实。

## `@ConfigurationProperties` 配置绑定与校验

自动配置类从不零散地写一堆 `@Value`，而是把同一前缀的配置收拢到一个强类型的 Properties 对象里，通过 `@EnableConfigurationProperties(DataSourceProperties.class)`（自动配置常用）或直接加 `@Component`（业务代码常用）注册到容器：

```java
@ConfigurationProperties(prefix = "app.feature")
@Validated   // 开启 JSR-303 校验，非法配置在启动期直接拦截报错
public class FeatureProperties {

    @NotBlank
    private String name;

    @Min(1) @Max(100)
    private int maxPoolSize = 20;

    // getter / setter ...
}
```

Spring Boot 的配置绑定支持**宽松绑定（Relaxed Binding）**：Java 字段 `maxPoolSize`（camelCase），在 `application.yml` 中推荐写成 `max-pool-size`（kebab-case），在环境变量中可以写成 `APP_FEATURE_MAX_POOL_SIZE`（全大写下划线），框架都会自动映射。关于多环境 Profile 切换与配置优先级，可以继续看 [Spring Boot 配置文件与 Profile](/notes/java-backend/config-profiles)。

## 实战：手写一个自定义 Starter

在公司内部沉淀通用能力（如统一鉴权 SDK、埋点上报客户端、自研 RPC 客户端）时，封装成自定义 Starter 是最优雅的复用方式。命名上遵守官方约定：官方 Starter 叫 `spring-boot-starter-xxx`，第三方与内部 Starter 叫 `xxx-spring-boot-starter`。规模较大时建议拆成 `starter`（仅管理依赖传递）和 `autoconfigure`（存放配置类与属性类）两个模块；轻量场景也可以合并为一个模块，目录结构如下：

<NoteTree :nodes="[
  {
    name: 'my-feature-spring-boot-starter/',
    tag: '自定义 Starter 模块',
    children: [
      {
        name: 'src/main/java/com/example/autoconfigure/',
        children: [
          { name: 'MyFeatureProperties.java', note: '@ConfigurationProperties(prefix = &quot;my.feature&quot;) 封装外部参数' },
          { name: 'MyFeatureAutoConfiguration.java', note: '@AutoConfiguration + 条件注解 + @ConditionalOnMissingBean 创建客户端' }
        ]
      },
      {
        name: 'src/main/resources/META-INF/',
        children: [
          {
            name: 'spring/',
            children: [
              { name: 'org.springframework.boot.autoconfigure.AutoConfiguration.imports', tag: 'Spring Boot 3', note: '每行写一个自动配置类全限定名' }
            ]
          },
          { name: 'spring.factories', tag: 'Spring Boot 2 兼容', note: '声明 EnableAutoConfiguration 键值映射' }
        ]
      }
    ]
  }
]" />

核心配置类只需二十行即可做到开箱即用、可开关、可覆盖：

```java
@AutoConfiguration
@ConditionalOnClass(MyFeatureClient.class)
@ConditionalOnProperty(prefix = "my.feature", name = "enabled", havingValue = "true", matchIfMissing = true)
@EnableConfigurationProperties(MyFeatureProperties.class)
public class MyFeatureAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public MyFeatureClient myFeatureClient(MyFeatureProperties properties) {
        return new MyFeatureClient(properties.getEndpoint(), properties.getTimeout());
    }
}
```

业务方只需在 `pom.xml` 引入该 Starter 并在 `application.yml` 中按需覆盖 `my.feature.endpoint` 等参数，`MyFeatureClient` 就会自动就绪并支持直接注入。

## 排查自动配置生效与排除冲突

当线上或本地遇到“明明引了依赖，某个 Bean 却没创建”或“莫名其妙自动装配了一个不想要的数据源”时，不要靠猜，直接用 `--debug` 启动（或在 `application.yml` 中临时配置 `debug: true`）。控制台会输出一份极其详尽的 **`CONDITIONS EVALUATION REPORT`**：

- **`Positive matches`**：列出所有生效的自动配置类及通过的具体条件。
- **`Negative matches`**：列出所有未生效的自动配置类，并精确指出是哪一条 `@ConditionalOnClass`、`@ConditionalOnProperty` 或 `@ConditionalOnMissingBean` 没过。

如果需要主动屏蔽某个内置自动配置（例如纯无数据库服务屏蔽数据源自动装配），既可以在启动类上用 `@SpringBootApplication(exclude = {DataSourceAutoConfiguration.class})`，也可以在 `application.yml` 中配置 `spring.autoconfigure.exclude` 列表。顺带留意，自动配置类如果本身涉及切面织入，依然遵循 [Spring AOP](/notes/java-backend/spring-aop) 与普通 Bean 一致的代理规则。

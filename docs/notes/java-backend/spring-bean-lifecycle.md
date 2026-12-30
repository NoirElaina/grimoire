---
title: Spring Bean 生命周期与循环依赖
sidebarTitle: Bean 生命周期与循环依赖
---

# Spring Bean 生命周期与循环依赖

如果说 [Spring IoC 与依赖注入](/notes/java-backend/spring-ioc-di) 讲的是容器宏观上的“图纸加载与调度”，那么 Bean 生命周期和循环依赖就是放大镜下的微观过程：一份 `BeanDefinition` 究竟经历了哪些步骤才变成可以直接注入的可用对象？当 `A` 依赖 `B`、`B` 又依赖 `A` 时，Spring 著名的“三级缓存”究竟解决了什么问题，又在哪些场景下无能为力？

## Bean 生命周期的完整执行链路

走进 `AbstractAutowireCapableBeanFactory.doCreateBean()` 源码，一个单例 Bean 从无到有核心分为**实例化、提前暴露、属性填充、初始化**四大阶段，而在容器关闭时再走**销毁**阶段：

<NoteFlow :steps="[
  {
    title: '1. 实例化 (createBeanInstance)',
    tag: '原始对象诞生',
    desc: '根据 BeanDefinition 推断最合适的构造器（或工厂方法），通过反射（或 CGLIB）创建出尚未填充属性的原始 Java 对象，包装在 BeanWrapper 中。'
  },
  {
    title: '2. 提前暴露工厂 (addSingletonFactory)',
    tag: '写入三级缓存',
    desc: '如果当前是单例、允许循环依赖且正处于创建中，就把一个生成早期引用的 ObjectFactory 放进三级缓存 singletonFactories，为后续可能出现的循环依赖留好逃生口。'
  },
  {
    title: '3. 属性填充 (populateBean)',
    tag: '依赖注入',
    desc: '由 AutowiredAnnotationBeanPostProcessor 等后置处理器解析 @Autowired、@Resource、@Value，递归调用 getBean() 获取并注入所依赖的其他 Bean。'
  },
  {
    title: '4. 初始化 (initializeBean)',
    tag: '增强与代理织入',
    desc: '按严格顺序执行 Aware 回调、BeanPostProcessor 前置处理、初始化方法，以及 BeanPostProcessor 后置处理（AOP 动态代理通常在此生成）。',
    items: [
      'invokeAwareMethods：回调 BeanNameAware / BeanFactoryAware / ApplicationContextAware',
      'applyBeanPostProcessorsBeforeInitialization：触发 @PostConstruct（InitDestroyAnnotationBeanPostProcessor）',
      'invokeInitMethods：先执行 InitializingBean.afterPropertiesSet()，再执行自定义 init-method',
      'applyBeanPostProcessorsAfterInitialization：AbstractAutoProxyCreator 在此生成 AOP 代理对象'
    ]
  },
  {
    title: '5. 就绪与销毁',
    tag: '入一级缓存 / DisposableBean',
    desc: '完整 Bean 存入一级缓存 singletonObjects 并清理二三级缓存；容器关闭时依次回调 @PreDestroy、DisposableBean.destroy() 与自定义 destroy-method。'
  }
]" />

把最容易混淆的回调顺序单独拎出来记住：**构造器 → 依赖注入 → Aware 接口 → `@PostConstruct` → `afterPropertiesSet()` → `init-method` → AOP 代理生成 → 就绪**。其中两个关键锚点尤其值得留意：第一，`@PostConstruct` 是在 `BeanPostProcessor` 的前置处理阶段触发的，因此它**早于** `InitializingBean.afterPropertiesSet()`；第二，在没有循环依赖的正常情况下，**AOP 代理是在初始化的最后一步才把原始对象包起来的**。

## 三级缓存的结构与查找机制

所谓“三级缓存”，指的是 `DefaultSingletonBeanRegistry` 类中定义的三个 `Map`：

| 缓存层级 | 源码字段名 | 底层类型 | 存放的内容与职责 |
| --- | --- | --- | --- |
| 一级缓存 | `singletonObjects` | `ConcurrentHashMap<String, Object>` | 已经走完完整生命周期、可直接对外提供的成品单例 Bean |
| 二级缓存 | `earlySingletonObjects` | `ConcurrentHashMap<String, Object>` | 提前暴露出来的早期单例引用（尚未完成属性填充或初始化，但若需要代理则已是代理对象） |
| 三级缓存 | `singletonFactories` | `HashMap<String, ObjectFactory<?>>` | 能够生成早期引用的工厂对象（Lambda 指向 `getEarlyBeanReference`） |

每次调用 `getBean()` 尝试获取单例时，底层都会先走 `getSingleton(String beanName, boolean allowEarlyReference)` 按“一级 → 二级 → 三级”的顺序逐级探查：

```java
protected Object getSingleton(String beanName, boolean allowEarlyReference) {
    Object singletonObject = this.singletonObjects.get(beanName);
    // 一级缓存未命中，且该 Bean 正处于创建过程中（singletonsCurrentlyInCreation）
    if (singletonObject == null && isSingletonCurrentlyInCreation(beanName)) {
        singletonObject = this.earlySingletonObjects.get(beanName);
        if (singletonObject == null && allowEarlyReference) {
            synchronized (this.singletonObjects) {
                // 双重检查，保证并发安全
                singletonObject = this.singletonObjects.get(beanName);
                if (singletonObject == null) {
                    singletonObject = this.earlySingletonObjects.get(beanName);
                    if (singletonObject == null) {
                        ObjectFactory<?> singletonFactory = this.singletonFactories.get(beanName);
                        if (singletonFactory != null) {
                            singletonObject = singletonFactory.getObject(); // 触发早期引用（或提前代理）
                            this.earlySingletonObjects.put(beanName, singletonObject);
                            this.singletonFactories.remove(beanName);
                        }
                    }
                }
            }
        }
    }
    return singletonObject;
}
```

注意最后这两行非常关键：**从三级缓存取出 `ObjectFactory` 并调用 `getObject()` 拿到早期引用后，会立刻把它晋升放进二级缓存 `earlySingletonObjects`，同时从三级缓存移除**。这样做的目的是保证单例一致性——假设 `A` 同时被 `B` 和 `C` 两个 Bean 循环依赖，当 `C` 再次来找 `A` 时会直接命中二级缓存，拿到与 `B` 完全相同的那份早期引用，不会重复调用工厂再去创建第二个代理对象。

## 循环依赖是如何被解开的

假设单例 `A` 和单例 `B` 通过字段或 setter 互相依赖，容器解开死锁的完整推演路径如下：

<NoteFlow :steps="[
  {
    title: '创建 A 并暴露工厂',
    tag: 'A 进三级缓存',
    desc: '容器反射实例化 A 的原始对象，将 A 的 ObjectFactory 放入三级缓存 singletonFactories；随后进入 populateBean 填充属性，发现依赖 B，转而去创建 B。'
  },
  {
    title: '创建 B 并回查 A',
    tag: '触发三级缓存命中',
    desc: '容器实例化 B 并把 B 的工厂放入三级缓存；填充 B 的属性时发现依赖 A，调用 getSingleton(A)。此时 A 正在创建中，穿透一二级缓存命中三级缓存。'
  },
  {
    title: 'A 早期引用晋升二级缓存',
    tag: '打破闭环',
    desc: '调用 A 的 ObjectFactory.getObject() 生成 A 的早期引用（若 A 需要 AOP 代理则在此提前生成），将其移入二级缓存并注入 B。'
  },
  {
    title: 'B 先完工，A 随后收尾',
    tag: '全部进入一级缓存',
    desc: 'B 拿到早期 A 后顺利完成初始化，存入一级缓存；调用栈回到 A 的 populateBean，A 拿到完整 B 后完成初始化，从二级缓存核对一致后存入一级缓存，清空二三级缓存。'
  }
]" />

整个闭环之所以能被打破，核心就在于**把“实例化（开辟内存地址）”和“属性填充（赋值引用）”拆成了两步**。`B` 在填充属性时，其实只需要拿到 `A` 的引用地址即可完成初始化，并不需要 `A` 此时已经把所有字段都填满。

## 核心追问：为什么必须用三级缓存，两级不够吗？

这是理解 Spring 循环依赖的真正分水岭。如果系统里**没有任何 Bean 需要 AOP 动态代理**，确实只需要两级缓存就够了——实例化完原始对象后直接塞进二级缓存，发生循环依赖时对方直接拿走原始对象引用即可。

但只要引入了 **AOP 动态代理**，两级缓存就会立刻面临两难困境：正常情况下，AOP 代理是在初始化的最后一步（`applyBeanPostProcessorsAfterInitialization`）才生成的。如果 `A` 需要被代理，而且发生了循环依赖，那么 `B` 提前拿到的就**必须是 `A` 的代理对象**，否则 `B` 持有着原始对象 `A`，而容器一级缓存里最终存着代理对象 `A`，整个系统的单例语义与切面增强就彻底错乱了。

如果为了兼容两级缓存，强行把所有 Bean 的 AOP 代理都提前到实例化之后就生成，虽然能解决循环依赖，却违背了 Spring 的生命周期设计原则（在属性都没填充、初始化回调还没跑完之前就过早生成所有代理）。

于是 Spring 用第三级缓存存放了一个**延迟执行的工厂 `ObjectFactory`**，其核心回调指向 `getEarlyBeanReference()`：

```java
protected Object getEarlyBeanReference(String beanName, RootBeanDefinition mbd, Object bean) {
    Object exposedObject = bean;
    if (!mbd.isSynthetic() && hasInstantiationAwareBeanPostProcessors()) {
        for (SmartInstantiationAwareBeanPostProcessor bp : getBeanPostProcessorCache().smartInstantiationAware) {
            exposedObject = bp.getEarlyBeanReference(exposedObject, beanName);
        }
    }
    return exposedObject;
}
```

这套延迟决策机制一举两得：
- **没有发生循环依赖时**：三级缓存里的 `ObjectFactory` 压根不会被调用，AOP 代理照旧在初始化的最后一步生成，完全不破坏原有生命周期。
- **真正发生循环依赖时**：`ObjectFactory.getObject()` 被触发，`AbstractAutoProxyCreator.getEarlyBeanReference()` 提前为 `A` 创建代理对象，并把 `beanName` 登记到 `earlyProxyReferences` 集合里。等到 `A` 后面走到初始化最后一步 `postProcessAfterInitialization()` 时，会先检查 `earlyProxyReferences`，发现自己已经提前代理过了，就直接跳过，确保不会对 `A` 重复套两层代理。

## 三级缓存无能为力的三种场景

即便有了三级缓存，它也只适用于**单例作用域 + 属性/Setter 注入**的场景。遇到以下三种情况，Spring 依然会直接报错：

第一，**构造器注入形成的循环依赖**。当 `AService(BService b)` 和 `BService(AService a)` 互相写在构造器里时，实例化 `A` 必须先传入 `B`，此时 `A` 连自己的原始对象都还没 `new` 出来，根本走不到 `addSingletonFactory()` 写入三级缓存的那一步。容器立刻抛出 `BeanCurrentlyInCreationException`。

第二，**`prototype` 多例作用域的循环依赖**。多例 Bean 每次请求都会创建全新实例，根本不进入单例缓存池，自然也就没有三级缓存可借用，发生循环依赖直接报错。

第三，**`@Async` 等非 `SmartInstantiationAwareBeanPostProcessor` 体系生成的代理**。`@Async` 的代理是由 `AsyncAnnotationBeanPostProcessor` 在初始化后置处理阶段单独包出来的，它**并没有实现 `getEarlyBeanReference()` 提前暴露代理**。一旦带有 `@Async` 方法的 Bean 卷入循环依赖，对方提前拿到的是原始对象，而该 Bean 最终在初始化结束时被换成了异步代理对象。Spring 在 `doCreateBean` 末尾做一致性校验时，发现注入给别人的原始对象和最终包装出的代理不是同一个引用，就会直接抛出经典报错：

```text
Bean with name 'xxx' has been injected into other beans ... in its raw version
as part of a circular reference, but has eventually been wrapped.
```

## Spring Boot 的态度与工程解法

从 Spring Boot 2.6 开始，官方已经将 `spring.main.allow-circular-references` 的默认值改为了 `false`——默认在启动期直接禁止任何循环依赖。虽然你可以手动把它改回 `true` 让项目强行跑起来，但这本质上是掩耳盗铃。

在真实项目里撞上循环依赖，正确的处理优先级应当是：

1. **拆分职责（首选）**：把 `AService` 和 `BService` 互相纠缠的公共读写逻辑抽离到第三个独立的底层组件（如 `OrderDomainService` 或 `UserProfileReader`），让依赖关系变成清晰的无环有向图（DAG）。
2. **事件驱动解耦**：如果 `A` 只是在完成某件事后通知 `B` 做后续动作，完全可以让 `A` 通过 `ApplicationEventPublisher` 发布领域事件，由 `B` 使用 `@EventListener` 监听，彻底消除直接引用。
3. **`@Lazy` 延迟注入（应急兜底）**：在历史老代码暂时无法大刀阔斧重构时，可以在构造器参数上标注 `@Lazy`（如 `public AService(@Lazy BService bService)`）。Spring 会为 `BService` 注入一个轻量级的延迟代理，等到运行时第一次真正调用 `bService` 的方法时再去容器里解析真实 Bean，从而绕开启动期的创建闭环。

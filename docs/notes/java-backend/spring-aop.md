---
title: Spring AOP
sidebarTitle: AOP
---

# Spring AOP

在后端业务系统里，日志埋点、声明式事务、接口鉴权、方法级限流这类横切关注点如果直接硬编码在每个 Service 方法里，很快就会把核心业务逻辑淹没。AOP（面向切面编程）的核心价值，就是把这些通用能力抽离成独立的切面，在不侵入业务代码的前提下统一织入。Spring AOP 的底层并不像 AspectJ 那样在编译期修改字节码，而是采用**运行时动态代理**：在 Bean 初始化的最后阶段为其包上一层代理对象，外部调用方法时先穿过一条有序的拦截器链，再落到真正的目标对象上。

## 核心术语与映射关系

理解 Spring AOP 的源码，先把几个高频概念和实际代码一一对上号：

| 术语 | 概念含义 | Spring 中的具体落地 |
| --- | --- | --- |
| **Aspect（切面）** | 横切逻辑的模块化载体，由切点和通知组成 | 标注了 `@Aspect` 的配置/组件类 |
| **JoinPoint（连接点）** | 程序执行过程中允许织入增强的节点 | Spring AOP 仅支持**方法执行**级别的连接点 |
| **Pointcut（切点）** | 筛选哪些连接点需要被增强的匹配规则 | `@Pointcut` 定义的 `execution(...)`、`@annotation(...)` 表达式 |
| **Advice（通知/增强）** | 在匹配到的连接点上具体执行的逻辑 | `@Before`、`@After`、`@AfterReturning`、`@AfterThrowing`、`@Around` |
| **Target（目标对象）** | 被代理包裹的原始业务对象 | 容器里的原始 Service Bean |
| **Weaving（织入）** | 将切面逻辑应用到目标对象并生成代理的过程 | 运行时通过 JDK 动态代理或 CGLIB 动态生成代理类 |

## 运行时动态代理：JDK 动态代理与 CGLIB

Spring AOP 依赖 `AopProxy` 抽象，底层提供两种动态代理实现。

### JDK 动态代理

基于标准库 `java.lang.reflect.Proxy` 实现，前提是**目标类必须实现至少一个接口**。运行期间，JVM 会动态生成一个实现了相同接口的代理类（如 `$Proxy0`），所有接口方法调用都会被转发给 `InvocationHandler.invoke()`：

```java
UserService proxy = (UserService) Proxy.newProxyInstance(
    classLoader,
    new Class[]{UserService.class},
    (proxyObj, method, args) -> {
        System.out.println("before: " + method.getName());
        Object result = method.invoke(target, args);  // 反射调用目标对象方法
        System.out.println("after: " + method.getName());
        return result;
    }
);
```

代理对象和目标对象是兄弟关系（同属一个接口的实现），因此只能代理接口中声明的方法，且无法强转为目标实现类本身。

### CGLIB 动态代理

基于 ASM 字节码框架在运行时**动态生成目标类的子类**，通过重写父类方法来织入增强逻辑，不要求目标类实现接口：

```java
Enhancer enhancer = new Enhancer();
enhancer.setSuperclass(OrderService.class);
enhancer.setCallback((MethodInterceptor) (obj, method, args, proxy) -> {
    System.out.println("before: " + method.getName());
    Object result = proxy.invokeSuper(obj, args);  // 通过 FastClass 机制调用父类原始方法
    System.out.println("after: " + method.getName());
    return result;
});
OrderService proxy = (OrderService) enhancer.create();
```

由于采用继承机制，CGLIB **无法代理 `final` 类和 `final` / `private` / `static` 方法**（子类无法继承或重写）。在调用性能上，CGLIB 生成了 `FastClass` 索引直接按方法编号跳转，避免了纯反射调用的开销；而在 JDK 17+ 强封装模块化环境下，若涉及反射生成字节码可能需要配合 `--add-opens` 参数放行。

### Spring 的代理选型策略

在 Spring Framework 原生源码的 `DefaultAopProxyFactory.createAopProxy()` 中，如果目标类实现了接口，默认优先走 JDK 动态代理；若没有实现接口，或显式设置了 `proxyTargetClass = true`（例如 `@EnableAspectJAutoProxy(proxyTargetClass = true)`），则走 CGLIB。

但从 **Spring Boot 2.x 起，`spring.aop.proxy-target-class` 的默认值改为了 `true`**，也就是说 Spring Boot 项目默认一律优先使用 CGLIB 代理。这么改是为了避免一个常见坑：当某个业务类实现了接口、但调用方按具体实现类类型注入（`@Autowired UserServiceImpl`）时，JDK 动态代理生成的兄弟对象无法赋值给实现类类型，启动会直接报错，而 CGLIB 生成的子类天然兼容按接口注入和按实现类注入两种写法。

| 对比维度 | JDK 动态代理 | CGLIB 动态代理 |
| --- | --- | --- |
| 目标类要求 | 必须实现接口 | 无需接口，但类与方法不能是 `final` |
| 代理与目标关系 | 实现同一接口（兄弟关系） | 继承目标类（父子关系） |
| 代理创建开销 | 较快（直接生成接口代理字节码） | 稍慢（需通过 ASM 生成子类及 FastClass 字节码） |
| 方法调用开销 | 反射调用（高版本 JDK 优化后差距已极小） | `FastClass` 直接索引调用 |
| Spring Boot 2.x+ 默认 | 否 | 是（`spring.aop.proxy-target-class=true`） |

## 五种通知类型与拦截器责任链

Spring AOP 提供了五种通知注解，其中 `@Around` 功能最强，能够同时控制是否放行目标方法（`ProceedingJoinPoint.proceed()`）、篡改入参、改写返回值以及捕获处理异常，实际项目里使用率最高：

```java
@Aspect
@Component
public class LogAspect {

    @Pointcut("execution(* com.example.service..*.*(..))")
    public void servicePointcut() {}

    @Before("servicePointcut()")
    public void before(JoinPoint jp) {
        log.info("before: {}.{}", jp.getTarget().getClass().getSimpleName(), jp.getSignature().getName());
    }

    @After("servicePointcut()")
    public void after(JoinPoint jp) {
        log.info("after");
    }

    @AfterReturning(pointcut = "servicePointcut()", returning = "result")
    public void afterReturning(JoinPoint jp, Object result) {
        log.info("return: {}", result);
    }

    @AfterThrowing(pointcut = "servicePointcut()", throwing = "ex")
    public void afterThrowing(JoinPoint jp, Exception ex) {
        log.error("exception: {}", ex.getMessage());
    }

    @Around("servicePointcut()")
    public Object around(ProceedingJoinPoint pjp) throws Throwable {
        long start = System.currentTimeMillis();
        try {
            return pjp.proceed(); // 必须调用 proceed() 放行，且必须把返回值 return 出去
        } finally {
            log.info("cost: {}ms", System.currentTimeMillis() - start);
        }
    }
}
```

写 `@Around` 时最容易犯的低级错误，是调用了 `pjp.proceed()` 却忘了把结果 `return` 出去（直接 `return null;`），导致业务调用方莫名其妙拿到空值。

当多个通知甚至多个切面（如事务切面 + 限流切面 + 日志切面）叠加在同一个方法上时，Spring 会把所有匹配到的通知统一适配成 `MethodInterceptor`，组装成一条拦截器链，由 `ReflectiveMethodInvocation`（JDK 代理）或 `CglibMethodInvocation`（CGLIB 代理）以**递归责任链模式**驱动执行：

```java
// ReflectiveMethodInvocation.proceed() 核心逻辑简化
public Object proceed() throws Throwable {
    // 索引走到链尾，说明所有拦截器前置逻辑均已通过，真正反射/FastClass 调用目标方法
    if (this.currentInterceptorIndex == this.interceptorsAndDynamicMethodMatchers.size() - 1) {
        return invokeJoinpoint();
    }
    Object interceptorOrInterceptionAdvice =
            this.interceptorsAndDynamicMethodMatchers.get(++this.currentInterceptorIndex);
    return ((MethodInterceptor) interceptorOrInterceptionAdvice).invoke(this);
}
```

同一切面内五种通知在责任链中的嵌套流转顺序如下：

<NoteFlow :steps="[
  {
    title: 'ExposeInvocationInterceptor & @Around 前半段',
    tag: '最外层入口',
    desc: '首先暴露当前调用上下文，接着进入 AspectJAroundAdvice 执行 pjp.proceed() 之前的前置逻辑。'
  },
  {
    title: '@Before 前置通知',
    tag: 'MethodBeforeAdviceInterceptor',
    desc: '在目标方法真正执行前触发，然后继续调用 mi.proceed() 向下推进。'
  },
  {
    title: '目标方法执行 (invokeJoinpoint)',
    tag: '业务核心',
    desc: '拦截器链到达终点，真正调用原始业务 Bean 的目标方法。'
  },
  {
    title: '@AfterReturning / @AfterThrowing 与 @After',
    tag: '结果与兜底',
    desc: '正常返回时回调 @AfterReturning，抛出异常时回调 @AfterThrowing；随后无论成败都在 finally 中执行 @After。'
  },
  {
    title: '@Around 后半段',
    tag: '收尾返回',
    desc: '控制权回到 AspectJAroundAdvice 中 pjp.proceed() 之后的代码，最终将结果返回给调用方。'
  }
]" />

这种责任链设计让每个切面只需专注自身逻辑并通过 `@Order` 控制外内嵌套顺序，完全无需知道链上还有哪些其他切面。

## 切点表达式与自定义注解实战

切点（`Pointcut`）最常见的写法有两种。一种是按方法签名匹配的 `execution(修饰符? 返回类型 包名.类名.方法名(参数类型) 异常?)`，例如 `execution(* com.example.service..*.*(..))` 匹配 `service` 包及子包下所有类的所有方法，`execution(* save*(..))` 匹配所有以 `save` 开头的方法。但 `execution` 强绑定包路径和方法命名，一旦重构改名容易静默失效。

工程中**更推荐基于 `@annotation` 搭配自定义注解**，语义清晰且与包路径解耦，也支持通过 `&&`、`||`、`!` 与 `execution` 自由组合。下面是一个典型的“自定义 `@RateLimit` 注解 + AOP 限流切面”实战实现：

```java
@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
public @interface RateLimit {
    int qps() default 100;
    String key() default "";
}
```

对应的切面类借助 `ConcurrentHashMap` 缓存每个接口维度对应的 Guava `RateLimiter`，在 `@Around` 通知里通过 `@annotation(rateLimit)` 直接把注解实例绑定为方法参数，省去手动反射取注解的样板代码：

```java
@Aspect
@Component
public class RateLimitAspect {

    private final Map<String, RateLimiter> limiters = new ConcurrentHashMap<>();

    @Around("@annotation(rateLimit)")
    public Object around(ProceedingJoinPoint pjp, RateLimit rateLimit) throws Throwable {
        String key = rateLimit.key().isEmpty()
            ? pjp.getSignature().toLongString()
            : parseKey(rateLimit.key(), pjp); // 可结合 SpEL 解析如 #userId

        RateLimiter limiter = limiters.computeIfAbsent(key,
            k -> RateLimiter.create(rateLimit.qps()));

        if (!limiter.tryAcquire()) {
            throw new BusinessException("请求过于频繁，请稍后再试");
        }
        return pjp.proceed();
    }
}
```

使用时只需在 Controller 或 Service 方法上贴上 `@RateLimit(qps = 10, key = "#userId")`，横切限流与业务逻辑就彻底分开了。如果需要做 HTTP 请求级别的全局拦截（比如统一鉴权、设置 `traceId`、修改请求头），则应区分清楚 AOP 与 Web 层的 [过滤器与拦截器](/notes/java-backend/filter-interceptor) 的职责边界——后者工作在 Servlet 与 Spring MVC 路由层，前者工作在任意 Spring Bean 的方法调用层。

## 自调用失效：Spring AOP 最大的坑

理解了动态代理原理，就能一眼看穿 Spring 里最臭名昭著的失效陷阱——**同类内部自调用**：

```java
@Service
public class OrderService {

    public void process(Order order) {
        this.validate(order);   // 直接调用原始对象的 this，完全绕过了代理对象！
        save(order);
    }

    @Transactional
    public void validate(Order order) {
        // 这里的 @Transactional 和自定义切面全部不会生效
    }
}
```

调用链之所以失效，是因为外部请求穿过代理进入 `process()` 后，方法体内部的代码已经运行在**原始目标对象（`target`）**上了。此时 `this` 指向的是未经增强的原始对象，调用 `this.validate()` 就是一次纯粹的普通 Java 方法调用，压根不会经过代理对象和 `ReflectiveMethodInvocation` 拦截器链。

解决自调用问题有三种标准方式：

1. **拆分到独立的 Bean（最推荐）**：把 `validate()` 拆到另一个专门的 `OrderValidator` 或领域服务里，通过依赖注入调用，天然走代理，代码职责也更清晰。
2. **`@Lazy` 自注入**：在当前类注入自身的代理引用（`@Autowired @Lazy private OrderService self;`），然后调用 `self.validate(order)`。加上 `@Lazy` 是为了避免触发启动期循环依赖检查。
3. **`AopContext.currentProxy()`**：在启动类开启 `@EnableAspectJAutoProxy(exposeProxy = true)`，Spring 会把当前代理对象暴露到 `ThreadLocal` 中，在方法里通过 `((OrderService) AopContext.currentProxy()).validate(order)` 强转调用。

自调用只是声明式事务失效的常见原因之一，关于非 `public` 方法、异常被吞、受检异常未指定 `rollbackFor` 等完整场景，详见 [Spring 事务失效场景](/notes/java-backend/transaction-failure-scenarios)。

## AOP 与循环依赖、以及 Spring AOP vs AspectJ

在容器启动阶段，AOP 代理的织入与 [Spring IoC 与依赖注入](/notes/java-backend/spring-ioc-di) 以及 [Bean 生命周期与循环依赖](/notes/java-backend/spring-bean-lifecycle) 紧密咬合：正常情况下 `AbstractAutoProxyCreator` 在 Bean 初始化的最后一步才生成代理；但一旦发生循环依赖，正是靠三级缓存里的 `ObjectFactory` 回调 `getEarlyBeanReference()` 提前生成代理并记录到 `earlyProxyReferences`，才既保证了注入一致性又不破坏无循环依赖时的正常代理时机。如果遇到带 `@Async` 或自定义切面的 Bean 卷入循环依赖，首选依然是拆分依赖而不是绕过容器检查。

最后不要把 **Spring AOP** 和 **AspectJ** 混为一谈：Spring AOP 只是借用了 AspectJ 的注解语法（`@Aspect`、`@Pointcut`、`execution`），底层依然是运行时动态代理，只能拦截 Spring 容器托管 Bean 的方法调用；而真正的 AspectJ 是通过 `ajc` 编译器在编译期或类加载期（LTW）直接改写 `.class` 字节码，虽然配置复杂度更高，但支持拦截字段读写、构造器以及普通 `new` 出来的非 Spring 对象，且不存在同类自调用失效问题。在绝大多数业务后端系统中，Spring AOP 的能力与简洁度已经完全够用。

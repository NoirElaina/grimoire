---
title: Java 设计模式实战
sidebarTitle: 设计模式
---

# Java 设计模式实战

学设计模式最怕死记硬背 23 个名字。真实业务开发和面试里，没人会让你默写教科书定义，而是甩给你一个具体场景：多渠道支付怎么加新渠道不改老代码、Servlet Filter 链为什么像洋葱、`Integer.valueOf(127) == Integer.valueOf(127)` 为什么返回 `true`、或者 Spring `@Transactional` 为什么同类自调用会失效。把每个模式背后的**设计原则、完整代码示例、每个类与方法的角色分工、JDK/Spring/MyBatis 里的真实落地以及什么时候不该过度设计**串起来，模式才真正变成了顺手的工程武器。

## 六大设计原则（SOLID + 迪米特法则）

所有 23 种模式本质上都是这六条原则在不同约束下的具体推演：

<NoteTree :nodes="[
  {
    name: '面向对象六大设计原则',
    tag: 'SOLID + LKP',
    note: '判断一段抽象是“合理演进”还是“过度设计”的底层尺子',
    children: [
      { name: '单一职责原则（SRP）', tag: 'Single Responsibility', note: '一个类只承担一种变化原因；订单落库、发邮件、发短信应拆到 OrderService / OrderMapper / Notifier，不能全塞一个类' },
      { name: '开闭原则（OCP）', tag: 'Open / Closed', note: '对扩展开放、对修改关闭；新增支付渠道时应新增策略类，而不是往 PayService 的 if-else 里继续堆分支' },
      { name: '里氏替换原则（LSP）', tag: 'Liskov Substitution', note: '子类替换父类后程序行为契约不变；经典反例是 Square 继承 Rectangle 并强行同步改宽高，继承必须满足行为契约而非只图代码复用' },
      { name: '接口隔离原则（ISP）', tag: 'Interface Segregation', note: '接口要小而专；别让 SmartSpeaker 被迫实现包含 call()/takePhoto() 的胖接口 SmartDevice 而到处抛 UnsupportedOperationException' },
      { name: '依赖倒置原则（DIP）', tag: 'Dependency Inversion', note: '高层模块和低层实现都依赖抽象接口；OrderService 构造注入 OrderRepository 而非直接 new MysqlOrderMapper()，这正是 Spring DI 的核心' },
      { name: '迪米特法则（LKP）', tag: 'Law of Demeter', note: '只和直接朋友通信；把 user.getDepartment().getManager().approve(req) 收口为 user.approveByManager(req)，Spring 三层架构正是典型实践' }
    ]
  }
]" />

用一段最直观的对比代码看懂**依赖倒置（DIP）**和**接口隔离（ISP）**在日常编码里的差别：

```java
// 依赖倒置反例：高层 OrderService 直接 new 具体实现，换存储或写单测 Mock 都动不了
public class BadOrderService {
    private final MysqlOrderMapper orderMapper = new MysqlOrderMapper();
}

// 依赖倒置正例：高层与低层都面向 OrderRepository 抽象接口，由 Spring 容器注入具体实现
public class GoodOrderService {
    private final OrderRepository orderRepository;

    public GoodOrderService(OrderRepository orderRepository) {
        this.orderRepository = orderRepository;
    }
}

// 接口隔离正例：把胖接口 SmartDevice 拆成小而专的能力接口，智能音箱按需组合
public interface Phone { void call(); }
public interface MusicPlayer { void playMusic(); }
public interface WebBrowser { void browseWeb(); }

public class SmartSpeaker implements MusicPlayer, WebBrowser {
    @Override public void playMusic() { /* 播放音乐 */ }
    @Override public void browseWeb() { /* 语音检索 */ }
}
```

## 创建型模式：掌控对象的诞生

创建型模式解决的核心问题是**把“使用对象”和“怎么 `new` 出这个对象”解耦**，避免复杂的构造逻辑散落在业务代码各处。

### 单例模式（Singleton）

全局只需一个实例时（如连接池管理器、配置中心客户端、无状态工具组件），单例模式避免重复创建开销并统一维护全局状态。Java 里常见的四种写法在线程安全、懒加载、防反射和防反序列化上差异很大：

| 实现方式 | 线程安全 | 懒加载 | 防反射破坏 | 防反序列化破坏 | 核心底层机制 |
| --- | --- | --- | --- | --- | --- |
| 饿汉式 | 是 | 否 | 否 | 否 | 依赖 JVM 类加载 `<clinit>` 方法的天然互斥，类一加载就初始化 |
| 双重检查锁（DCL） | 是 | 是 | 否 | 否 | `synchronized` 保证互斥，`volatile` 禁止指令重排 |
| 静态内部类（Holder） | 是 | 是 | 否 | 否 | 首次调用 `getInstance()` 才触发内部类加载，兼具懒加载与无锁安全 |
| 枚举单例 | 是 | 否 | 是 | 是 | JVM 禁止反射调用枚举构造器，序列化仅按枚举名还原同一实例 |

手写**双重检查锁（DCL）**时，面试最高频的追问是“为什么 `instance` 必须加 `volatile`”：

```java
public class DclSingleton {

    // volatile 通过内存屏障禁止“分配内存 -> 赋值引用 -> 初始化对象”的重排序
    private static volatile DclSingleton instance;

    private DclSingleton() {}

    public static DclSingleton getInstance() {
        if (instance == null) {                  // 第一次检查：已初始化时直接无锁返回，保障性能
            synchronized (DclSingleton.class) {
                if (instance == null) {          // 第二次检查：防止多线程同时通过外层判断后重复创建
                    instance = new DclSingleton();
                }
            }
        }
        return instance;
    }
}
```

`new DclSingleton()` 在字节码层面分三步：① 分配堆内存、② 执行构造器初始化字段、③ 把内存地址赋给 `instance` 引用。如果没有 `volatile`，JIT 编译器和 CPU 可能重排为 ① → ③ → ②：线程 A 刚把非空引用写出去还没来得及初始化字段，线程 B 就在外层 `if (instance == null)` 看到非空并拿走了一个**半成品对象**。

如果不需要在构造阶段传复杂外部参数，**静态内部类**写法更干净；如果要彻底防住 `Constructor.setAccessible(true)` 反射攻击和反序列化生成新副本，《Effective Java》推荐直接用**枚举单例**：

```java
// 静态内部类：Holder 只在首次调用 getInstance() 时被 JVM 加载，由 <clinit> 保证线程安全
public class HolderSingleton {
    private HolderSingleton() {}
    private static class Holder {
        private static final HolderSingleton INSTANCE = new HolderSingleton();
    }
    public static HolderSingleton getInstance() {
        return Holder.INSTANCE;
    }
}

// 枚举单例：JVM 在 Constructor.newInstance() 里硬编码禁止反射实例化枚举
public enum EnumSingleton {
    INSTANCE;
    public void doSomething() { /* 业务逻辑 */ }
}
```

在 Spring 项目里，`@Service`、`@Component`、`@Repository` 默认就是容器内单例，不需要自己手写单例壳子。但要注意：**Spring 单例是“每个 `ApplicationContext` 内唯一”**，在父子容器或多节点分布式部署下并不是全局唯一，且单例 Bean 持有可变成员变量会立刻引发线程安全问题（参见 [ThreadLocal 与线程安全](./threadlocal.md)）。

### 工厂模式：简单工厂、工厂方法与抽象工厂

工厂模式把 `new` 具体类的细节集中收口，随着扩展维度增加演化出三个层次：

#### 1. 简单工厂 vs 工厂方法

简单工厂用一个静态方法按参数决定创建哪个子类，结构最轻，但每加一个新产品都要改 `switch`（违反开闭原则）；工厂方法则给每种产品配一个专属工厂类，新增产品只需加类不改老代码：

```java
public interface Weapon {
    void shoot();
}

public class AK47 implements Weapon {
    @Override public void shoot() { System.out.println("AK47 射击"); }
}

public class Sniper implements Weapon {
    @Override public void shoot() { System.out.println("Sniper 射击"); }
}

// 简单工厂：适合产品种类少且稳定的场景
public class SimpleWeaponFactory {
    public static Weapon create(String type) {
        return switch (type.toLowerCase()) {
            case "ak47"   -> new AK47();
            case "sniper" -> new Sniper();
            default -> throw new IllegalArgumentException("未知武器类型: " + type);
        };
    }
}

// 工厂方法：每种产品对应独立工厂，新增 UZI 只需新增 UZIFactory，符合开闭原则
public interface WeaponFactory {
    Weapon create();
}

public class AK47Factory implements WeaponFactory {
    @Override public Weapon create() { return new AK47(); }
}

public class SniperFactory implements WeaponFactory {
    @Override public Weapon create() { return new Sniper(); }
}
```

#### 2. 抽象工厂与 Spring `FactoryBean`

工厂方法一次造**一种**产品，**抽象工厂**一次造**一族配套产品**（产品族 × 产品等级二维组合）。比如游戏里有“现代武器族”和“古代武器族”，每族都同时包含 `Gun` 和 `Sword`：

```java
public interface Gun { void shoot(); }
public interface Sword { void slash(); }

// 抽象工厂：约定一族配套产品的创建契约
public interface EquipmentFactory {
    Gun createGun();
    Sword createSword();
}

// 现代族工厂：保证产出的枪和刀属于同一时代风格
public class ModernEquipmentFactory implements EquipmentFactory {
    @Override public Gun createGun() { return () -> System.out.println("步枪射击"); }
    @Override public Sword createSword() { return () -> System.out.println("军刀劈砍"); }
}

// 古代族工厂
public class AncientEquipmentFactory implements EquipmentFactory {
    @Override public Gun createGun() { return () -> System.out.println("弩箭发射"); }
    @Override public Sword createSword() { return () -> System.out.println("青铜剑劈砍"); }
}
```

在 Spring 生态里，`@Bean` 方法本身就是工厂方法，而 `FactoryBean<T>` 则是封装复杂第三方客户端创建的标准工厂接口——比如 MyBatis 的 `SqlSessionFactoryBean`，或者自己封装 `HttpClientFactoryBean` 屏蔽超时和协议配置：

```java
@Component
public class HttpClientFactoryBean implements FactoryBean<HttpClient> {

    // 容器注入 HttpClient 时，实际拿到的是 getObject() 返回的实例，而非 FactoryBean 本身
    @Override
    public HttpClient getObject() {
        return HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .version(HttpClient.Version.HTTP_2)
            .build();
    }

    @Override
    public Class<?> getObjectType() {
        return HttpClient.class;
    }
}
```

### 建造者模式（Builder）

当一个对象有五六个字段且大部分可选时，重载一堆构造器会导致参数组合爆炸，调用方写 `new Order("ORD-001", null, null, "北京", null)` 根本分不清哪个 `null` 对应哪个字段。建造者模式把**必填参数放进 `Builder` 构造器**，**可选参数拆成具名链式方法**，最后由 `build()` 一次性产出**所有字段都是 `final` 的不可变对象**：

```java
public class Order {

    private final String orderId;    // 必填
    private final BigDecimal amount; // 必填
    private final String coupon;     // 可选
    private final String address;    // 可选
    private final String remark;     // 可选

    private Order(Builder builder) {
        this.orderId = builder.orderId;
        this.amount = builder.amount;
        this.coupon = builder.coupon;
        this.address = builder.address;
        this.remark = builder.remark;
    }

    public static Builder builder(String orderId, BigDecimal amount) {
        return new Builder(orderId, amount);
    }

    public static class Builder {
        private final String orderId;
        private final BigDecimal amount;
        private String coupon;
        private String address;
        private String remark;

        public Builder(String orderId, BigDecimal amount) {
            this.orderId = orderId;
            this.amount = amount;
        }

        public Builder coupon(String coupon)   { this.coupon = coupon; return this; }
        public Builder address(String address) { this.address = address; return this; }
        public Builder remark(String remark)   { this.remark = remark; return this; }

        public Order build() {
            // 可在此集中做跨字段业务校验，保证产出的 Order 始终处于合法状态
            return new Order(this);
        }
    }
}

// 调用端语义清晰，彻底告别一串 null 占位
Order order = Order.builder("ORD-001", new BigDecimal("99.00"))
    .coupon("SAVE10")
    .address("北京")
    .remark("加急")
    .build();
```

日常工程里用 Lombok 的 `@Builder` 一行注解就能生成等价代码；JDK 里的 `StringBuilder`、`Stream.Builder` 和 `HttpRequest.newBuilder()` 都是这一思路的经典落地。

### 原型模式（Prototype）

当创建一个对象的成本很高（需要查库或远程拼装），又需要保留当前状态的独立副本时，原型模式通过克隆已有实例绕过构造器。Java 中实现 `Cloneable` 并调用 `super.clone()` 默认只做**浅拷贝**——基本类型复制值，但 `List<Item>` 这类引用字段依然和原对象共享同一份内存，改副本会污染原对象；必须递归拷贝可变子对象才能实现**深拷贝**：

```java
public class OrderDraft implements Cloneable {

    private String orderId;
    private List<OrderItem> items;

    @Override
    public OrderDraft clone() {
        try {
            OrderDraft copy = (OrderDraft) super.clone();
            // 关键：重建集合并深拷贝每个元素，断开与原对象 items 引用的共享
            copy.items = this.items.stream()
                .map(OrderItem::clone)
                .collect(Collectors.toCollection(ArrayList::new));
            return copy;
        } catch (CloneNotSupportedException e) {
            throw new AssertionError(e);
        }
    }
}
```

Spring 的 `@Scope("prototype")` 也是原型思想：每次从容器获取都新建实例。但要注意：**单例 Bean 直接注入 prototype Bean 只会在容器启动时注入一次**，prototype 会被“钉死”成单例；想要每次业务调用都拿到全新实例，需要注入 `ObjectProvider<OrderContext>` 并调用 `provider.getObject()`（或使用 `@Lookup`）。

## 结构型模式：优雅地组装与增强对象

结构型模式关注类与对象如何组合出更灵活的结构，核心口诀是**多用组合、少用继承**。

### 适配器、装饰器与代理的本质区别

这三个模式的代码长相高度相似（都包了一层对象并做委托），但设计意图泾渭分明：

| 模式 | 一句话定位 | 接口关系 | 谁负责创建/传入目标对象 | 典型框架案例 |
| --- | --- | --- | --- | --- |
| 适配器（Adapter） | **转接头**（消除接口不兼容） | 实现目标接口，内部持有不同接口的被适配者 | 适配器内部持有或注入 | Spring MVC `HandlerAdapter` |
| 装饰器（Decorator） | **加料套娃**（动态叠加功能） | 与被装饰者实现**同一接口** | 调用方显式层层传入 | JDK `BufferedInputStream`、Spring `TransactionAwareCacheDecorator` |
| 代理（Proxy） | **守门人**（控制访问与横切增强） | 与目标对象实现同一接口或继承目标类 | 代理/框架透明创建与管理，调用方无感知 | Spring AOP（`@Transactional` / `@Async` / `@Cacheable`） |

### 适配器模式（Adapter）

当第三方 SDK 的方法签名（如 `DingTalkSdk.pushMessage(chatId, text, type)`）与系统内部统一的 `MessageSender.send(to, content)` 不兼容时，写一层适配器做参数和语义转换即可：

```java
// 系统内部期望的目标接口
public interface MessageSender {
    void send(String to, String content);
}

// 第三方 SDK：方法名和参数列表都不兼容，且无法修改源码
public class DingTalkSdk {
    public void pushMessage(String chatId, String text, String type) {
        System.out.println("钉钉消息: " + chatId + " - " + text);
    }
}

// 适配器：实现目标接口，内部组合被适配者并完成参数转换
public class DingTalkAdapter implements MessageSender {

    private final DingTalkSdk sdk;

    public DingTalkAdapter(DingTalkSdk sdk) {
        this.sdk = sdk;
    }

    @Override
    public void send(String to, String content) {
        sdk.pushMessage(to, content, "text");
    }
}
```

Spring MVC 的 `HandlerAdapter` 是最经典的框架级适配器：`DispatcherServlet` 不关心后端 Controller 到底是 `@RequestMapping` 方法、老式 `Controller` 接口还是 `HttpRequestHandler`，而是统一交给对应的适配器（如 `RequestMappingHandlerAdapter`）执行 `ha.handle(request, response, handler)`（链路详见 [Spring MVC 请求链路](./spring-mvc-request-flow.md)）。

### 装饰器模式（Decorator）

如果用继承给 `AK47` 同时叠加火焰、冰冻、暴击效果，子类数量会按组合数爆炸（`FireIceAK47`、`IceFireAK47`...）。装饰器让抽象基类 `WeaponDecorator` 和核心类 `AK47` **实现同一个 `Weapon` 接口**并持有 `Weapon` 引用，这样装饰器就能自由包裹核心对象甚至包裹另一个装饰器：

```java
// 装饰器基类：实现同一 Weapon 接口，并持有被装饰对象引用
public abstract class WeaponDecorator implements Weapon {

    protected final Weapon weapon;

    public WeaponDecorator(Weapon weapon) {
        this.weapon = weapon;
    }

    @Override
    public void shoot() {
        weapon.shoot();
    }
}

// 具体装饰器：在委托前后动态叠加新能力
public class FireDecorator extends WeaponDecorator {
    public FireDecorator(Weapon weapon) { super(weapon); }

    @Override
    public void shoot() {
        super.shoot();
        System.out.println("附加火焰伤害");
    }
}

public class IceDecorator extends WeaponDecorator {
    public IceDecorator(Weapon weapon) { super(weapon); }

    @Override
    public void shoot() {
        super.shoot();
        System.out.println("附加冰冻效果");
    }
}

// 任意顺序动态组合，类数量从指数爆炸降为线性增长
Weapon w = new FireDecorator(new IceDecorator(new AK47()));
w.shoot();
```

Java I/O 流里的 `new DataInputStream(new BufferedInputStream(new FileInputStream("data.txt")))` 正是依靠共同基类 `FilterInputStream` 实现的教科书级装饰器；Spring 里的 `TransactionAwareCacheDecorator` 则通过给 `Cache` 套壳，赋予其“事务提交后才写缓存”的能力。

### 代理模式（Proxy）与 Spring AOP 底层原理

静态代理要为每个接口手写代理类，接口一多立刻失控；Java 生态真正的核心是**运行时动态代理**：

- **JDK 动态代理**：通过 `Proxy.newProxyInstance` 在运行时动态生成实现目标接口的字节码类（`$Proxy0`），所有方法调用统一路由到 `InvocationHandler.invoke()`。**硬约束是目标类必须实现接口**。
- **CGLIB 动态代理**：通过 `Enhancer` 在运行时生成目标类的**子类**并重写方法，内部借助 `MethodProxy.invokeSuper`（基于 FastClass 索引，避免每次反射调用）回调父类原方法。**硬约束是不能代理 `final` 类、`final` 方法和 `private` 方法**。

```java
// 1. JDK 动态代理（要求 UserServiceImpl 必须实现 UserService 接口）
UserService real = new UserServiceImpl();
UserService jdkProxy = (UserService) Proxy.newProxyInstance(
    real.getClass().getClassLoader(),
    real.getClass().getInterfaces(),
    (proxy, method, args) -> {
        System.out.println("[JDK 代理] 开始: " + method.getName());
        Object result = method.invoke(real, args);
        System.out.println("[JDK 代理] 结束: " + method.getName());
        return result;
    }
);

// 2. CGLIB 动态代理（通过继承生成子类，无需接口，但无法代理 final/private 方法）
Enhancer enhancer = new Enhancer();
enhancer.setSuperclass(UserServiceImpl.class);
enhancer.setCallback((MethodInterceptor) (obj, method, args, methodProxy) -> {
    System.out.println("[CGLIB 代理] 开始: " + method.getName());
    Object result = methodProxy.invokeSuper(obj, args); // 回调父类真实实现
    System.out.println("[CGLIB 代理] 结束: " + method.getName());
    return result;
});
UserServiceImpl cglibProxy = (UserServiceImpl) enhancer.create();
```

Spring Boot 2.x 之后默认开启 `spring.aop.proxy-target-class=true`，即使目标类实现了接口也默认走 CGLIB。在 Bean 生命周期的后置处理阶段，`AbstractAutoProxyCreator`（一种 `BeanPostProcessor`）会扫描当前 Bean 是否匹配 `@Transactional`、`@Async`、`@Cacheable` 或自定义 `@Aspect` 切点；一旦匹配，就把生成的代理对象塞进容器替代原始对象（原理详见 [Spring AOP 与代理机制](./spring-aop.md)）。

也正因为是基于代理，**同类内部自调用 `this.createOrder(req)`**、方法为 `private`/`final`、在构造器里调用被代理方法或手动 `new` 对象都会绕过代理导致事务/切面静默失效（完整排错见 [Spring 事务失效场景](./transaction-failure-scenarios.md)）。解决同类自调用的常见写法是拆到独立 Service，或 `@Lazy` 注入自身代理：

```java
@Service
public class OrderService {

    @Autowired
    @Lazy
    private OrderService self; // 注入的是 Spring 容器里的代理对象，@Lazy 打破循环依赖

    @Transactional(rollbackFor = Exception.class)
    public void createOrder(OrderRequest req) { /* 落库 + 扣库存 */ }

    public void batchCreate(List<OrderRequest> list) {
        for (OrderRequest req : list) {
            // this.createOrder(req) 会绕过代理导致无事务；通过 self 调用才会触发事务切面
            self.createOrder(req);
        }
    }
}
```

### 外观模式（Facade）

把库存、支付、物流、通知四个子系统的编排收口到一个简洁的 `OrderFacade` 里，调用方只需调用 `orderFacade.placeOrder(req)` 即可，不必逐个依赖和理解四个子系统的调用顺序：

```java
@Service
public class OrderFacade {

    private final InventoryService inventory;
    private final PaymentService payment;
    private final LogisticsService logistics;
    private final NotificationService notification;

    public OrderFacade(InventoryService inventory, PaymentService payment,
                       LogisticsService logistics, NotificationService notification) {
        this.inventory = inventory;
        this.payment = payment;
        this.logistics = logistics;
        this.notification = notification;
    }

    public String placeOrder(OrderRequest req) {
        inventory.deduct(req.getSkuId(), req.getQty());
        payment.pay(req.getOrderId(), req.getAmount());
        String trackingNo = logistics.ship(req.getOrderId());
        notification.notify(req.getUserId(), "订单已发货: " + trackingNo);
        return trackingNo;
    }
}
```

Spring 里的 `JdbcTemplate`（屏蔽 Connection/Statement/ResultSet 繁琐管理）、`RestClient` 和 `ApplicationContext` 本身都是典型外观。

### 组合模式（Composite）

面对文件系统、组织架构、多级菜单或商品分类这类树形结构，组合模式让叶子节点（`File`）和容器节点（`Directory`）实现同一个接口 `FileSystemNode`，调用方递归计算总大小或打印目录树时完全不需要写 `instanceof` 分支：

```java
// 统一抽象：叶子与容器对外暴露完全一致的操作契约
public interface FileSystemNode {
    String getName();
    long getSize();
    void print(String indent);
}

// 叶子节点：单个文件
public class FileLeaf implements FileSystemNode {
    private final String name;
    private final long size;

    public FileLeaf(String name, long size) {
        this.name = name;
        this.size = size;
    }

    @Override public String getName() { return name; }
    @Override public long getSize() { return size; }
    @Override public void print(String indent) {
        System.out.println(indent + name + " (" + size + "B)");
    }
}

// 容器节点：文件夹，持有子 FileSystemNode 列表并递归委托
public class DirectoryNode implements FileSystemNode {
    private final String name;
    private final List<FileSystemNode> children = new ArrayList<>();

    public DirectoryNode(String name) { this.name = name; }
    public void add(FileSystemNode node) { children.add(node); }

    @Override public String getName() { return name; }

    @Override
    public long getSize() {
        return children.stream().mapToLong(FileSystemNode::getSize).sum();
    }

    @Override
    public void print(String indent) {
        System.out.println(indent + name + "/");
        for (FileSystemNode child : children) {
            child.print(indent + "  ");
        }
    }
}
```

MyBatis 解析 XML 动态 SQL 时，`<if>`（`IfSqlNode`）、纯文本（`TextSqlNode`）和混合节点（`MixedSqlNode`）全部实现同一个 `SqlNode.apply(DynamicContext)` 接口，这才支撑起了 `<where>` 里嵌 `<if>`、`<if>` 里嵌 `<foreach>` 的无限递归（详见 [MyBatis 动态 SQL](./mybatis-xml-dynamic-sql.md)）。

### 享元模式（Flyweight）

享元模式将对象拆成**不可变的共享内部状态**和**随调用传入的外部状态**，相同内部状态的对象全局只造一份。经典面试题 `Integer.valueOf(127) == Integer.valueOf(127)` 为 `true` 而 `128` 为 `false`，正是因为 `Integer.IntegerCache` 预缓存了 `-128 ~ 127` 的对象池；类似的还有 `String` 常量池、`Boolean.TRUE/FALSE`。

手写一个棋盘棋子享元工厂可以看得更清楚——棋盘上哪怕有上千颗棋子，颜色只有黑白两种，把颜色当内部状态共享，坐标 `(x, y)` 当外部状态传入：

```java
// 享元对象：只保存不可变的内部状态（color）
public class ChessPiece {
    private final Color color;

    public ChessPiece(Color color) { this.color = color; }

    // 外部状态（坐标）在渲染时传入，不保存在对象字段里
    public void display(int x, int y) {
        System.out.println(color + " 棋子落在 (" + x + ", " + y + ")");
    }
}

// 享元工厂：按内部状态缓存，保证每种颜色全局唯一实例
public class ChessPieceFactory {
    private static final Map<Color, ChessPiece> CACHE = new EnumMap<>(Color.class);

    public static ChessPiece get(Color color) {
        return CACHE.computeIfAbsent(color, ChessPiece::new);
    }
}
```

### 桥接模式（Bridge）

当系统存在两个独立变化的维度（例如“消息紧急度：普通/加急” × “发送渠道：邮件/短信/钉钉”），用继承会产生 $M \times N$ 个类；桥接模式让抽象类 `Message` 持有 `MessageChannel` 接口引用作为“桥”，两个维度各自独立扩展互不干扰：

```java
// 维度 1：发送渠道（实现层）
public interface MessageChannel {
    void deliver(String to, String content);
}

public class SmsChannel implements MessageChannel {
    @Override
    public void deliver(String to, String content) {
        System.out.println("短信发给 " + to + ": " + content);
    }
}

// 维度 2：消息类型（抽象层），内部持有渠道引用作为“桥”
public abstract class Message {
    protected final MessageChannel channel;

    public Message(MessageChannel channel) {
        this.channel = channel;
    }

    public abstract void send(String to, String content);
}

public class UrgentMessage extends Message {
    public UrgentMessage(MessageChannel channel) { super(channel); }

    @Override
    public void send(String to, String content) {
        channel.deliver(to, "【加急】" + content);
    }
}

// 运行时自由组合两个维度
Message msg = new UrgentMessage(new SmsChannel());
msg.send("13800138000", "服务器 CPU 告警");
```

JDBC 里 `java.sql.Connection`（抽象）与各家数据库驱动（实现）通过 `DriverManager` 桥接，切换 MySQL 到 PostgreSQL 时业务代码无需重写。

## 行为型模式：梳理对象间的协作与流转

行为型模式解决的是“算法怎么切换、流程怎么约束、事件怎么广播、状态怎么安全流转”。

### 策略模式（Strategy）：消灭 `if-else` 的 Spring 标准姿势

业务里遇到多渠道支付、多规则折扣计算、多格式报表导出，把每种算法抽成 `PaymentStrategy` 接口的实现类，运行时按条件切换。在 Spring 里甚至不需要手写工厂 `switch`，直接利用 Spring 自动按 Bean 名称注入 `Map<String, PaymentStrategy>`，或者注入 `List<PaymentStrategy>` 配合策略自身的 `supports(channel)` 路由：

```java
public interface PaymentStrategy {
    boolean supports(String channel);
    void pay(BigDecimal amount);
}

@Component("alipay")
public class AlipayStrategy implements PaymentStrategy {
    @Override public boolean supports(String channel) { return "alipay".equalsIgnoreCase(channel); }
    @Override public void pay(BigDecimal amount) { System.out.println("支付宝支付 " + amount); }
}

@Component("wechat")
public class WechatPayStrategy implements PaymentStrategy {
    @Override public boolean supports(String channel) { return "wechat".equalsIgnoreCase(channel); }
    @Override public void pay(BigDecimal amount) { System.out.println("微信支付 " + amount); }
}

// 方式 1：按 Bean 名称 O(1) 路由（最常用）
@Service
public class PayRouter {
    private final Map<String, PaymentStrategy> strategyMap;

    public PayRouter(Map<String, PaymentStrategy> strategyMap) {
        this.strategyMap = strategyMap;
    }

    public void pay(String channel, BigDecimal amount) {
        PaymentStrategy strategy = strategyMap.get(channel);
        if (strategy == null) {
            throw new BizException(ErrorCode.PAY_CHANNEL_NOT_SUPPORTED);
        }
        strategy.pay(amount);
    }
}
```

如果匹配条件不是单一字符串而是多条件组合（比如“渠道 + 金额区间 + 会员等级”），则注入 `List<PaymentStrategy>` 遍历调用 `supports(...)` 选出第一个命中的策略。后续接入银联或 Apple Pay，只需新建一个标注 `@Component` 的策略类，`PayRouter` 一行代码都不用动。

### 模板方法模式（Template Method）：固定骨架 + 钩子扩展

如果多个子类的主流程完全一致、只有中间几个步骤存在差异，就在抽象父类里用 **`final` 修饰模板方法**锁死流程顺序，把必须由子类实现的步骤声明为 `protected abstract`，把可选扩展点写成带默认空实现的**钩子方法（Hook）**：

```java
public abstract class AbstractOrderProcessor {

    // 模板方法：final 锁死流程骨架，防止子类破坏执行顺序
    public final void process(OrderRequest req) {
        validate(req);              // 1. 抽象步骤：子类必须实现
        Order order = create(req);  // 2. 抽象步骤：子类必须实现
        afterCreate(order);         // 3. 钩子方法：子类按需覆盖
        log(order);                 // 4. 公共步骤：父类统一收口
    }

    protected abstract void validate(OrderRequest req);
    protected abstract Order create(OrderRequest req);

    // 钩子方法：提供默认空实现，虚拟商品订单无需覆盖
    protected void afterCreate(Order order) {}

    private void log(Order order) {
        System.out.println("订单处理完成: " + order.getOrderId());
    }
}

public class PhysicalOrderProcessor extends AbstractOrderProcessor {
    @Override
    protected void validate(OrderRequest req) {
        if (req.getAddress() == null) throw new BizException("实物订单必须填写收货地址");
    }
    @Override
    protected Order create(OrderRequest req) { return new Order(req.getOrderId(), OrderType.PHYSICAL); }
    @Override
    protected void afterCreate(Order order) { System.out.println("预约仓库发货"); }
}
```

模板方法是 Spring 源码里出现频率最高的模式：`JdbcTemplate.execute` 锁死了“取连接 → 执行 `StatementCallback` → 关语句 → 释放连接与异常翻译”的骨架；`TransactionTemplate` 锁死了事务启停；最顶层的 `AbstractApplicationContext.refresh()` 更是用十几个固定步骤搭起了整个 Spring 容器的启动骨架（见 [Spring IoC 与依赖注入](./spring-ioc-di.md)）。选型上记住一条经验：**能用组合（策略模式，运行时可替换）就优先用策略，只有流程骨架确实强固定且需要严格约束执行顺序时，才用继承（模板方法）。**

### 观察者模式（Observer）与 Spring 事务事件

观察者模式实现一对多的发布/订阅解耦。手写主题类 `EventPublisher` 时，订阅者集合应选用 **`CopyOnWriteArrayList`** 而非 `ArrayList`，避免广播遍历期间有监听者动态注册或注销触发 `ConcurrentModificationException`：

```java
public interface Observer {
    void update(String event, Object data);
}

public class EventPublisher {
    // 读多写少且遍历期间可能动态增删监听者，用 CopyOnWriteArrayList 避免并发修改异常
    private final List<Observer> observers = new CopyOnWriteArrayList<>();

    public void subscribe(Observer observer)   { observers.add(observer); }
    public void unsubscribe(Observer observer) { observers.remove(observer); }

    public void publish(String event, Object data) {
        for (Observer o : observers) {
            o.update(event, data);
        }
    }
}
```

在 Spring 工程里，直接使用内置的 `ApplicationEventPublisher` 配合 `@EventListener` 即可。这里最关键的实战分水岭是 **`@EventListener` 与 `@TransactionalEventListener` 的区别**：`@EventListener` 在 `publishEvent` 调用瞬间同步触发，仍在当前事务上下文中；而向外部推 MQ 或发通知必须用 `@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)` 配合 `@Async`，确保只有主事务提交成功后才触发（详见 [本地事务与外部副作用](./transaction-outbox-side-effects.md)）：

```java
@Service
public class OrderEventService {
    private final ApplicationEventPublisher publisher;

    public OrderEventService(ApplicationEventPublisher publisher) {
        this.publisher = publisher;
    }

    @Transactional(rollbackFor = Exception.class)
    public void createOrder(OrderRequest req) {
        orderMapper.insert(req.toDO());
        publisher.publishEvent(new OrderCreatedEvent(req.getOrderId()));
    }
}

@Component
public class MqOrderEventListener {
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    @Async("eventExecutor")
    public void onOrderCreated(OrderCreatedEvent event) {
        mqProducer.send("order.exchange", event.getOrderId());
    }
}
```

至于选进程内 Spring 事件还是消息队列（RabbitMQ/Kafka），边界很清晰：**同 JVM 内的模块解耦用 Spring 事件（微秒级），跨服务或要求持久化 ACK 兜底的分布式协作必须走 MQ**，两者常组合使用。

### 责任链模式（Chain of Responsibility）与洋葱模型

请求依次穿过一条处理器链，分为**纯责任链**（找到唯一匹配者处理完就停）和**非纯责任链**（每个节点都参与加工并继续往下传）。业务里常用来串联“鉴权 → 参数校验 → 风控检查”：

```java
public abstract class RequestHandler {
    protected RequestHandler next;

    public RequestHandler setNext(RequestHandler next) {
        this.next = next;
        return next; // 返回 next 支持链式拼装
    }

    public final void handle(OrderRequest request) {
        doHandle(request);
        if (next != null) {
            next.handle(request);
        }
    }

    protected abstract void doHandle(OrderRequest request);
}

// 组装链条：认证 -> 参数校验 -> 风控
RequestHandler chain = new AuthHandler();
chain.setNext(new ParamValidateHandler())
     .setNext(new RiskCheckHandler());
chain.handle(request);
```

后端框架里几乎清一色是非纯责任链：Servlet 的 `FilterChain`、Spring MVC 的 `HandlerExecutionChain`、Spring Cloud Gateway 的 `GatewayFilterChain`、Sentinel 的 `ProcessorSlotChain` 以及 MyBatis 的 `InterceptorChain`。其中 `FilterChain` 通过维护索引 `pos`，每个 `Filter` 在 `chain.doFilter(req, resp)` 前写前置逻辑、之后写后置逻辑，自然形成了**进去正序、出来逆序的洋葱模型**（执行细节见 [过滤器与拦截器](./filter-interceptor.md)）：

```java
public class SimpleFilterChain {
    private final List<Filter> filters;
    private int pos = 0;

    public SimpleFilterChain(List<Filter> filters) {
        this.filters = filters;
    }

    public void doFilter(ServletRequest req, ServletResponse resp) throws IOException, ServletException {
        if (pos < filters.size()) {
            Filter current = filters.get(pos++);
            // 把 this 传下去：Filter 在调用 chain.doFilter 前执行前置逻辑，返回后执行后置逻辑
            current.doFilter(req, resp, this);
        }
    }
}
```

### 状态机模式（State Machine）

订单（待支付 → 已支付 → 已发货 → 已完成/已取消）、审批流这类有严格流转规则的对象，如果把状态判断全塞进一个方法里的嵌套 `if-else`，很快就会改一处崩三处。标准状态模式把每个状态抽成实现 `OrderState` 接口的独立类，由当前状态自己决定允许哪些动作以及切到哪个新状态：

```java
public interface OrderState {
    void pay(OrderContext ctx);
    void ship(OrderContext ctx);
    void cancel(OrderContext ctx);
}

// 上下文：持有当前状态，将所有业务操作委托给当前状态对象
public class OrderContext {
    private OrderState currentState;

    public OrderContext(OrderState initialState) { this.currentState = initialState; }
    public void changeState(OrderState newState) { this.currentState = newState; }

    public void pay()    { currentState.pay(this); }
    public void ship()   { currentState.ship(this); }
    public void cancel() { currentState.cancel(this); }
}

public class PendingState implements OrderState {
    @Override
    public void pay(OrderContext ctx) {
        System.out.println("支付成功");
        ctx.changeState(new PaidState());
    }
    @Override
    public void ship(OrderContext ctx) {
        throw new BizException("待支付状态不能发货");
    }
    @Override
    public void cancel(OrderContext ctx) {
        System.out.println("订单已取消");
        ctx.changeState(new CancelledState());
    }
}
```

在 Java 后端订单实战中，比起手写十几个状态类，更推荐轻量级声明式状态机（如阿里开源的 **COLA StateMachine**），无状态、线程安全，可以直接作为 Spring 单例 Bean 使用：

```java
StateMachine<Status, Event, Order> stateMachine = StateMachineBuilder
    .<Status, Event, Order>create("ORDER_SM")
    .externalTransition()
        .from(Status.PENDING).to(Status.PAID)
        .on(Event.PAY)
        .perform(ctx -> System.out.println("支付订单: " + ctx.getMessage().getId()))
    .externalTransition()
        .from(Status.PAID).to(Status.SHIPPED)
        .on(Event.SHIP)
        .perform(ctx -> System.out.println("订单发货"))
    .externalTransition()
        .from(Status.PENDING).to(Status.CANCELLED)
        .on(Event.CANCEL)
        .perform(ctx -> System.out.println("取消订单"))
    .build();

stateMachine.fireEvent(Status.PENDING, Event.PAY, order);
```

### 命令模式（Command）与迭代器模式（Iterator）

**命令模式**把“请求”封装成对象，从而支持排队、异步调度和撤销/重做（JDK 的 `Runnable` 和 `Callable` 就是最纯粹的命令抽象，交给线程池排队执行）：

```java
public interface Command {
    void execute();
    void undo();
}

public class AddTextCommand implements Command {
    private final Document doc;
    private final String text;

    public AddTextCommand(Document doc, String text) {
        this.doc = doc;
        this.text = text;
    }

    @Override public void execute() { doc.append(text); }
    @Override public void undo()    { doc.removeLast(text.length()); }
}

// 借助历史栈实现撤销
Deque<Command> history = new ArrayDeque<>();
Command cmd = new AddTextCommand(doc, "hello");
cmd.execute();
history.push(cmd);
history.pop().undo();
```

**迭代器模式**统一顺序遍历集合而不暴露底层数组或链表结构，增强 `for` 循环底层就是语法糖。面试常考 **`fail-fast` 与 `fail-safe` 的区别**：`ArrayList` / `HashMap` 在遍历时校验 `modCount`，在增强 `for` 循环里直接调 `list.remove(s)` 会立刻抛 `ConcurrentModificationException`，必须改用 `Iterator.remove()`；而 `CopyOnWriteArrayList` 遍历的是快照副本，不报错但遍历期间看不到最新写入：

```java
// fail-fast 正确删除方式：通过 Iterator.remove() 同步维护 expectedModCount
List<String> list = new ArrayList<>(List.of("a", "b", "c"));
Iterator<String> it = list.iterator();
while (it.hasNext()) {
    if ("b".equals(it.next())) {
        it.remove();
    }
}

// fail-safe：遍历内部旧数组快照，遍历期间删除不抛异常，但本次遍历看不到变更
CopyOnWriteArrayList<String> cowList = new CopyOnWriteArrayList<>(List.of("a", "b", "c"));
for (String s : cowList) {
    if ("b".equals(s)) {
        cowList.remove(s);
    }
}
```

其余四个低频行为型模式在业务里极少手写，认出框架出处即可：**中介者模式**把多对多网状依赖收归中心调度（Spring MVC `DispatcherServlet`）；**备忘录模式**保存快照以便回滚（数据库 Savepoint、文本撤销）；**访问者模式**适合数据结构稳定但操作多变的遍历（ASM 字节码遍历、JDK `FileVisitor`）；**解释器模式**用于语法树求值（Spring SpEL 与正则引擎）。

## 多模式组合实战与反过度设计底线

真实生产系统从来不是孤立套用某一个模式，而是把几个模式像积木一样拼起来。以高频面试题**“设计一个可扩展的多渠道支付系统”**为例，模板方法、策略、Spring 容器工厂、AOP 代理与事务观察者四块各司其职：

<NoteFlow :steps="[
  { title: '模板方法锁死支付骨架', tag: 'AbstractPayStrategy', desc: '父类 final pay() 固定执行：公共参数校验 -> 子类 prePay 预下单 -> 子类 doPay 扣款 -> 公共后置记录。' },
  { title: '策略 + Spring 容器路由', tag: 'PayRouter + Map 注入', desc: '支付宝、微信、银联各自继承基类并标 @Component；PayRouter 通过 Spring 自动注入 Map 按 channel O(1) 路由。' },
  { title: '动态代理透明织入事务', tag: '@Transactional AOP', desc: '本地支付单落库与流水记录由 Spring CGLIB 代理透明开启事务，不污染核心支付编排。' },
  { title: '事务观察者异步发通知', tag: '@TransactionalEventListener', desc: '支付事务 AFTER_COMMIT 后异步推送 PaySuccessEvent 投递 MQ，解耦积分、发货与对账下游。' }
]" />

对应的精简骨架代码如下：

```java
// 1. 策略接口 + 模板方法基类
public abstract class AbstractPayStrategy implements PaymentStrategy {

    @Override
    public final PayResult pay(PayRequest req) {
        validate(req);                   // 公共参数校验
        PrePayResult pre = prePay(req);  // 抽象步骤：各渠道预下单
        PayResult result = doPay(pre);   // 抽象步骤：各渠道执行扣款
        postPay(result);                 // 公共后置：记流水 / 发事件
        return result;
    }

    protected void validate(PayRequest req) { /* 公共校验 */ }
    protected abstract PrePayResult prePay(PayRequest req);
    protected abstract PayResult doPay(PrePayResult pre);
    protected void postPay(PayResult result) { /* 公共后置 */ }
}

// 2. 具体渠道策略：新增渠道只需加新类
@Component("alipay")
public class AlipayPayStrategy extends AbstractPayStrategy { /* ... */ }

@Component("wechat")
public class WechatPayStrategy extends AbstractPayStrategy { /* ... */ }

// 3. 路由入口（Spring 自动 Map 注入替代手写工厂）
@Service
public class UnifiedPayRouter {
    private final Map<String, PaymentStrategy> strategyMap;

    public UnifiedPayRouter(Map<String, PaymentStrategy> strategyMap) {
        this.strategyMap = strategyMap;
    }

    public PayResult pay(String channel, PayRequest req) {
        PaymentStrategy strategy = strategyMap.get(channel);
        if (strategy == null) {
            throw new BizException("不支持的支付渠道: " + channel);
        }
        return strategy.pay(req);
    }
}
```

最后一定记住什么时候**不要**用设计模式：当某个需求当前只有一个实现且短期毫无变化迹象、或者两行 `if-else` 就能一眼看懂时，千万别为了“将来可能会扩展”硬套一堆接口、工厂和策略类。工程上最实用的触发阈值是**三次法则（Rule of Three）**：**当同一个变化点已经出现 2 个以上分支，且第 3 个扩展即将到来时，再顺势重构引入设计模式**——好架构是演进出来的，不是凭空堆出来的。

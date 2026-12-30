---
title: Java ThreadLocal
sidebarTitle: ThreadLocal
---

# Java ThreadLocal

在多线程并发处理请求时，如果我们把当前登录用户或链路追踪 ID 存在一个普通的静态变量（如 `private static UserContext currentUser;`）里，不同线程同时读写立刻就会互相覆盖。`ThreadLocal` 提供的思路截然不同：它不靠加锁竞争同一份数据，而是为**每个线程维护一份彼此隔离的独立副本**。调用 `CURRENT_USER.get()` 时，每个线程拿到的都是属于自己的那一份上下文。

在 Java 后端框架里，这套机制随处可见：HTTP 请求的 `traceId` 透传、当前登录态 `UserContext`、多租户 ID、动态数据源路由键，以及 Spring 声明式事务底层的 `TransactionSynchronizationManager`（把当前线程绑定的数据库连接 `ConnectionHolder` 存在 `ThreadLocal` 里，保证同一事务内的多次 DAO 调用拿到同一条物理连接），全都是基于 `ThreadLocal` 构建的。

## 标准封装与使用规范

在实际项目中，通常会把 `ThreadLocal` 封装成一个工具类，并在 Web 请求的入口过滤器（或拦截器）里以 `try-finally` 的形式成对执行 `set` 和 `remove`：

```java
public final class UserContextHolder {
    private static final ThreadLocal<UserContext> HOLDER = new ThreadLocal<>();

    private UserContextHolder() {}

    public static void set(UserContext context) {
        HOLDER.set(context);
    }

    public static UserContext get() {
        return HOLDER.get();
    }

    public static void clear() {
        HOLDER.remove();
    }
}
```

在 `Filter` 中的标准生命周期绑定：

```java
try {
    UserContextHolder.set(parseUserContext(request));
    filterChain.doFilter(request, response);
} finally {
    UserContextHolder.clear();
}
```

`set` 之后必须在 `finally` 里 `remove`，这几乎是使用 `ThreadLocal` 的第一铁律。至于为什么不 `remove` 会酿成大祸，必须潜入源码看看数据究竟存在哪里。

## 底层存储真相：数据存在 `Thread` 里，而不是 `ThreadLocal` 里

这是初学时最容易想反的地方。很多人以为 `ThreadLocal` 内部维护着一个 `Map<Thread, T>`，用当前线程去查值。但 JDK 的真实设计恰好相反——**数据存在每个 `Thread` 对象自己的成员变量 `threadLocals` 里，`ThreadLocal` 对象本身不存任何业务数据，它只是那个 Map 里的一把 key**。

```java
// java.lang.Thread 中的成员变量
ThreadLocal.ThreadLocalMap threadLocals = null;
```

整个内存引用拓扑如下：

<NoteTree :nodes="[
  {
    name: 'Thread (当前线程实例)',
    tag: '数据真正宿主',
    note: '每个线程独享一份 ThreadLocalMap',
    children: [
      {
        name: 'ThreadLocalMap threadLocals',
        tag: '定制哈希表',
        note: '开放寻址法，初始容量 16，2 的幂次扩容',
        children: [
          {
            name: 'Entry[] table',
            tag: '槽位数组',
            note: 'Entry extends WeakReference<ThreadLocal<?>>',
            children: [
              { name: 'Entry.key (referent)', tag: '弱引用', note: '指向具体的 ThreadLocal 实例' },
              { name: 'Entry.value', tag: '强引用', note: '指向线程私有的业务对象（如 UserContext）' }
            ]
          }
        ]
      }
    ]
  }
]" />

这种“线程持有 Map”的设计非常精妙：第一，不同线程操作的是各自独立的 `ThreadLocalMap`，彻底消除了并发读写冲突，无需任何锁；第二，当一个普通线程执行完毕被销毁时，它名下的 `ThreadLocalMap` 会随着线程对象一起被 GC 回收，生命周期天然对齐。

顺着这个结构再看 `ThreadLocal.get()` 源码，一切就水到渠成了：

```java
public T get() {
    Thread t = Thread.currentThread();
    ThreadLocalMap map = getMap(t);          // 直接返回 t.threadLocals
    if (map != null) {
        ThreadLocalMap.Entry e = map.getEntry(this);  // 以当前 ThreadLocal(this) 作为 key 查找
        if (e != null) {
            return (T) e.value;
        }
    }
    return setInitialValue();                // map 为空或未命中时走初始化（默认 null）
}
```

## `ThreadLocalMap` 的开放寻址与黄金分割哈希

虽然名字里带 `Map`，但 `ThreadLocalMap` 并没有实现 `java.util.Map` 接口，它的底层结构和 [HashMap 底层结构](/notes/java-backend/hashmap-structure) 有本质区别：

| 对比维度 | `HashMap` | `ThreadLocalMap` |
| --- | --- | --- |
| 哈希冲突解决 | 拉链法（链表 + 红黑树） | 开放寻址法（线性探测，向后顺延找空槽） |
| Key 引用类型 | 强引用 | 弱引用（`Entry extends WeakReference<ThreadLocal<?>>`） |
| 扩容触发阈值 | `capacity * 0.75` | `capacity * 2 / 3`（先清理过期槽位，仍超 `threshold * 3 / 4` 才翻倍扩容） |
| 设计目标 | 通用海量键值对存储 | 专服务于单线程内少量上下文变量，结构极简省内存 |

定位数组下标时，`ThreadLocalMap` 使用的是 `int i = key.threadLocalHashCode & (len - 1);`。每个 `ThreadLocal` 实例在创建时，都会从一个静态 `AtomicInteger` 中按固定步长领取一个哈希码：

```java
private static final int HASH_INCREMENT = 0x61c88647;
```

`0x61c88647` 是一个与斐波那契散列（黄金分割比 $\frac{\sqrt{5}-1}{2} \times 2^{32}$）直接相关的魔数。它的数学特性在于：**连续创建的 `ThreadLocal` 实例生成的哈希值，在长度为 2 的幂次的数组中能够极其均匀地铺开**，最大程度减少线性探测的聚集冲突。当 `set` 时如果目标下标已被其他 `ThreadLocal` 占用，就顺着数组往后一格格探测（`nextIndex`），直到找到相同 key（覆盖 value）、遇到 `key == null` 的过期槽位（替换并顺带清理），或者遇到空槽位直接插入。

在扩容策略上，`ThreadLocalMap` 也很克制：当元素数量达到 `len * 2 / 3` 时先触发 `rehash()`，第一步是全表扫描执行 `expungeStaleEntries()` 清理所有 key 已被回收的陈旧 Entry；只有清理完后有效元素数依然 `>= threshold * 3 / 4`（即超过容量的一半）时，才会真正 `resize()` 将数组长度翻倍。

## 为什么 Key 用弱引用？内存泄漏与脏数据怎么发生？

看看 `Entry` 的定义：

```java
static class Entry extends WeakReference<ThreadLocal<?>> {
    Object value;
    Entry(ThreadLocal<?> k, Object v) {
        super(k);     // key 交给 WeakReference 保管，属于弱引用
        value = v;    // value 是普通字段，属于强引用
    }
}
```

之所以把 `key` 设计成弱引用，是一种**防御性止损**：假设某段代码在局部作用域里创建了一个 `ThreadLocal` 对象，用完后外部不再持有它的强引用。如果 `Entry.key` 也是强引用，那么只要线程还活着，`Thread -> ThreadLocalMap -> Entry -> ThreadLocal` 这条强引用链就会把 `ThreadLocal` 对象永远钉死在堆里；改成弱引用后，下一次 GC 就能把无主 `ThreadLocal` 回收掉，使对应的 `Entry.key` 变成 `null`。

但问题在于：**`Entry.key` 变成 `null` 了，`Entry.value` 依然被 `Entry` 强引用着**。此时堆内存里会留下一条依然可达的强引用链：

```text
Thread (长期存活的线程池工作线程)
  ──强引用──▶ ThreadLocalMap
                ──强引用──▶ Entry[] table
                              ──强引用──▶ Entry (key == null, 已成“孤儿”)
                                            ──强引用──▶ value (大业务对象，永远无法被 GC)
```

如果这是一条用完就销毁的普通线程，线程结束整条链自动断裂，不会泄漏。但线上服务普遍使用 Tomcat 请求线程池、MQ 消费线程池或自定义异步线程池，**工作线程会随着进程存活几天甚至几个月**。虽然 `ThreadLocalMap` 在 `get()`、`set()`、`remove()` 时内置了“被动启发式清理”（`expungeStaleEntry` / `cleanSomeSlots`），会顺手把探测路径上碰到的 `key == null` 槽位清掉，但它只清理路过的槽位，绝不保证清干净——如果你 `set` 完之后再也不访问这个 `ThreadLocal`，那个孤儿 `value` 就会一直占着内存。

更可怕的是，在线程池复用场景下，**忘记 `remove()` 甚至比内存泄漏更早引发线上 P0 事故——请求上下文串号（脏数据）**：

<NoteFlow :steps="[
  {
    title: '请求 A 进入 worker-1',
    tag: '写入上下文',
    desc: '过滤器解析用户 A 的 Token，调用 UserContextHolder.set(userId=1001)。'
  },
  {
    title: '请求 A 异常退出未清理',
    tag: '遗漏 remove()',
    desc: '由于未在 finally 中调用 remove()，worker-1 的 ThreadLocalMap 里依然残留 userId=1001。'
  },
  {
    title: '请求 B 复用 worker-1',
    tag: '越权串号',
    desc: '匿名请求 B（或跳过鉴权的接口）被分配到同一个 worker-1，直接调用 get() 竟然读到了用户 A 的身份！'
  }
]" />

而调用 `ThreadLocal.remove()` 时，底层会精准定位到该 `Entry`，先调用 `e.clear()` 断开弱引用，再立即执行 `expungeStaleEntry(i)` 把 `e.value = null` 并重排后续探测链上的元素，彻底斩断内存泄漏与数据串号两条隐患。

## 跨线程传递：`InheritableThreadLocal` 与 `TransmittableThreadLocal`

`ThreadLocal` 绑定在 `Thread.currentThread()` 上，一旦业务代码里开启了异步任务，上下文立刻就会丢失：

```java
UserContextHolder.set(userContext);

CompletableFuture.runAsync(() -> {
    UserContext context = UserContextHolder.get(); // 换了工作线程，这里拿到的是 null
});
```

为了解决父子线程传递，JDK 提供了 `InheritableThreadLocal`。它的底层原理并不神秘：`Thread` 类除了 `threadLocals`，还多维护了一个 `inheritableThreadLocals` 字段。`InheritableThreadLocal` 重写了 `getMap()` 和 `createMap()`，把读写目标切换到了这个新字段。当父线程 `new Thread()` 执行 `Thread.init()` 时，JVM 会检查父线程的 `inheritableThreadLocals` 是否为空，如果不为空就浅拷贝一份给新创建的子线程。

但 **`InheritableThreadLocal` 在线程池场景下几乎必然失效**。因为拷贝动作只发生在**子线程被创建的那一瞬间**，而线程池里的工作线程是提前建好并反复复用的，每次 `submit` 任务根本不会触发 `Thread.init()`，导致异步任务拿到的要么是 `null`，要么是线程第一次被创建时继承的早已过期的旧请求上下文。

要真正解决线程池跨线程透传，工程界最成熟的标准方案是阿里巴巴开源的 **`TransmittableThreadLocal`（TTL）**。它通过装饰器模式包装线程池（`TtlExecutors.getTtlExecutorService`）或任务（`TtlRunnable` / `TtlCallable`），把上下文传递的时机从“线程创建时”挪到了“任务提交与执行边界”：

1. **捕获（Capture）**：父线程提交任务时，抓取当前线程中所有活跃 TTL 的值形成一份快照，保存在任务包装器里。
2. **回放（Replay）**：任务真正调度到线程池的某个 worker 线程执行前，先备份 worker 线程原有的上下文，再把快照写入 worker 线程。
3. **恢复（Restore）**：任务执行完毕（无论正常还是异常），在 `finally` 中把 worker 线程恢复到执行前的状态，彻底避免污染下一个任务。

顺带一提，SLF4J / Logback 日志框架的 `MDC`（Mapped Diagnostic Context）底层（`MDCAdapter`）同样基于 `ThreadLocal`。在过滤器中写入 `traceId` 时，通常需要同时管理业务上下文与 `MDC`：

```java
try {
    TraceContext.set(traceId);
    MDC.put("traceId", traceId);
    filterChain.doFilter(request, response);
} finally {
    MDC.remove("traceId");
    TraceContext.clear();
}
```

同样，异步线程里的 `MDC` 也会丢失，需要配合 TTL 或自定义 `TaskDecorator` 在提交任务前手动抓取和回放。

## 工程实践中的三个避坑原则

在日常开发中，除了“线程池场景必须 `try-finally remove()`”这条红线，还有两个容易被误用的边界。第一，**不要用 `ThreadLocal` 隐藏核心业务参数**。它只适合承载 `traceId`、租户标识、灰度标、事务连接这类横切上下文；如果 `orderService.createOrder(userId, request)` 强依赖 `userId`，就应该老老实实写在方法签名里，否则方法会隐式依赖外部环境，单元测试、异步复用和问题排查都会变得极其痛苦。第二，**不要误以为 `ThreadLocal` 能让共享可变对象变安全**——它隔离的只是每个线程手里的**对象引用**；如果你把同一个 `List` 或同一个可变的 `Config` 实例 `set` 进多个线程的 `ThreadLocal`，多线程修改的依然是堆里同一个对象，照样存在并发安全问题。

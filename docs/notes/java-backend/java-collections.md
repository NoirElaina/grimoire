---
title: Java 常用集合
sidebarTitle: Java 集合
---

# Java 常用集合

选集合最怕只停留在“列表用 `List`、去重用 `Set`、键值用 `Map`”的表面。真正写业务代码时，面对一个数据结构需求，先问自己五个问题：**要不要有序、要不要去重、要不要按 key 快速查、会不会多线程并发读写、数据量大概多大**。把这五个问题想清楚，再对照每个实现类的底层数据结构和性能特征，选型自然不会跑偏。

| 顶层接口 | 常用实现类 | 核心定位 |
| --- | --- | --- |
| `List` | `ArrayList`、`LinkedList`、`CopyOnWriteArrayList` | 有序、可重复，支持按位置访问 |
| `Set` | `HashSet`、`LinkedHashSet`、`TreeSet` | 唯一去重与快速存在性判断 |
| `Map` | `HashMap`、`LinkedHashMap`、`TreeMap`、`ConcurrentHashMap` | 键值对映射与 $O(1)$ / $O(\log n)$ 检索 |
| `Queue` / `Deque` | `ArrayDeque`、`PriorityQueue`、`ConcurrentLinkedQueue` | 队列、双端队列、栈与优先级调度 |

## `ArrayList` 与 `LinkedList`：为什么业务里几乎都选前者？

**`ArrayList`** 底层就是一块连续的 `Object[] elementData` 数组。连续内存带来了两个碾压级优势：一是按索引 `get(i)` 直接计算偏移量，时间复杂度 $O(1)$；二是遍历时完美契合 CPU 缓存行（Cache Line）局部性原理，速度极快。它的短板在于中间位置插入或删除需要调用 `System.arraycopy` 整体挪动后续元素，复杂度 $O(n)$。

理解 `ArrayList` 的扩容机制能帮你省掉大量隐性 GC：
- **懒加载分配**：无参 `new ArrayList<>()` 时内部是一个空数组常量 `DEFAULTCAPACITY_EMPTY_ELEMENTDATA`，直到第一次 `add` 才真正分配默认容量 **10**。
- **1.5 倍扩容**：数组塞满后，按 `oldCapacity + (oldCapacity >> 1)` 扩容至 1.5 倍，并用 `Arrays.copyOf` 拷贝老元素。所以只要提前知道大致条数（比如要把查询结果 `records` 的 ID 抽出来），一定要写 `new ArrayList<>(records.size())` 一次性到位。

很多人对 **`LinkedList`** 存在一个刻板印象：“链表增删比数组快”。在真实工程里这往往是个误区：`LinkedList` 底层是双向链表（每个 `Node` 多持有一个 `prev` 和 `next` 引用），它确实做到了头尾增删 $O(1)$，但如果你要“在中间第 `i` 个位置插入”，单是寻址找到第 `i` 个节点就已经是 $O(n)$ 了；再加上节点分散在堆内存各处，遍历时频繁触发 CPU Cache Miss，实际吞吐往往还不如 `ArrayList`。因此普通列表优先 `ArrayList`，需要栈或队列时优先 `ArrayDeque`，`LinkedList` 真正不可替代的场景少之又少。

## `HashSet`、`LinkedHashMap` 与 `TreeMap`

- **`HashSet`**：底层直接组合了一个 `HashMap`，把元素当 key、用一个静态空对象 `PRESENT` 当 value（`map.put(e, PRESENT) == null`）。因此它的去重完全依赖元素的 `hashCode()` 和 `equals()`，自定义对象作为元素却忘了重写这两个方法，去重就会悄无声息地失效。日常排查权限或校验“商品是否在订单内”时，把 ID 列表转成 `HashSet` 做 $O(1)$ 的 `contains` 判断，远比在 `List` 上做 $O(n)$ 查找稳妥。如果需要保持插入顺序，换用基于 `LinkedHashMap` 的 `LinkedHashSet`。
- **`HashMap`**：后端最核心的组装利器（底层扰动、红黑树、扩容与死链细节见 [HashMap 结构](/notes/java-backend/hashmap-structure)）。业务里最经典的用法是避免 N+1 查询和双层 `for` 循环：先批量查出关联商品列表，用 `Collectors.toMap` 转成 `Map<Long, ProductDO>`，再遍历订单明细做 $O(1)$ 回填。切记只要 key 可能重复，`Collectors.toMap` 必须传入第三个合并函数 `(oldVal, newVal) -> newVal`，否则直接抛 `IllegalStateException`。
- **`LinkedHashMap`**：继承自 `HashMap`，额外用一条贯穿所有节点的双向链表记录顺序。默认构造 `accessOrder = false` 维持**插入顺序**（批量查库后想按原始顺序输出时，可把它作为 `Collectors.toMap` 的第四个参数 `LinkedHashMap::new`）；当把 `accessOrder` 设为 `true` 时，每次 `get` 或 `put` 都会把命中的节点挪到链表尾部，再重写 `removeEldestEntry` 在超容时淘汰链表头部最久未访问的节点，十几行代码就能写出一个工业级单机 LRU 缓存：
  ```java
  class LruCache<K, V> extends LinkedHashMap<K, V> {
      private final int capacity;

      LruCache(int capacity) {
          super(capacity, 0.75f, true); // 开启按访问顺序维护双向链表
          this.capacity = capacity;
      }

      @Override
      protected boolean removeEldestEntry(Map.Entry<K, V> eldest) {
          return size() > capacity; // 超过容量上限时自动淘汰队头最老节点
      }
  }
  ```
- **`TreeMap` / `TreeSet`**：底层是自平衡红黑树，增删查均为 $O(\log n)$。它的不可替代价值在于实现 `NavigableMap` 接口所带来的**有序范围检索**——比如按积分划分会员等级，直接调用 `levelMap.floorEntry(score)` 就能找出 `<= score` 的最高档位，还支持 `ceilingEntry`、`subMap`、`headMap`、`tailMap`。代价是 key 必须实现 `Comparable` 或构造时传入 `Comparator`，否则插入第二个元素就会抛 `ClassCastException`。

## 队列、栈与 `ArrayDeque`

写栈或队列时，请彻底告别古老的 `Stack` 类——它继承自早期遗留的 `Vector`，每个方法都粗暴加了 `synchronized` 性能极差，语义也不够纯粹。JDK 官方推荐的栈与双端队列首选是 **`ArrayDeque`**：底层采用 2 的幂长度的**循环数组**，靠 `head` 和 `tail` 两个下标指针取模回绕，头尾增删均摊 $O(1)$，没有 `LinkedList` 的节点对象开销且对缓存极其友好。当栈用 `push` / `pop`，当队列用 `offerLast` / `pollFirst`。注意它内部用 `null` 标记空槽，所以**不允许存放 `null` 元素**；且非线程安全，并发场景应改用 `ConcurrentLinkedQueue` 或阻塞队列 `LinkedBlockingQueue` / `ArrayBlockingQueue`。

## 并发容器：`ConcurrentHashMap` 与 `CopyOnWriteArrayList`

多线程共享读写 Map 时，绝不能心存侥幸用 `HashMap`，而应使用 **`ConcurrentHashMap`**。它的底层并发设计在 JDK 7 到 JDK 8 经历了一次彻底重构：
- **JDK 7 分段锁（`Segment`）**：内部维护一个继承自 `ReentrantLock` 的 `Segment[]` 数组（默认 16 段），每段管一小片 `HashEntry[]`，理论最大写并发度受限于段数。
- **JDK 8 `CAS + synchronized` 桶级锁**：彻底移除了 `Segment`，回归与 `HashMap` 相似的 `Node[]` + 链表 + 红黑树（`TreeBin` 代理）结构。目标桶为空时直接用无锁 **CAS** 写入头节点；桶非空时仅用 `synchronized` 锁住**当前这一个桶的头节点**，把锁粒度压缩到了单个槽位；`get` 读操作全程**不加锁**，依靠 `Node` 中 `volatile` 修饰的 `val` 和 `next` 保证内存可见性；扩容时允许其他前来写入的线程遇到 `ForwardingNode` 后一起协助迁移；`size()` 借鉴了 `LongAdder` 的分段计数思路（`baseCount + CounterCell[]`），避免高并发下争抢单个计数变量，因此返回的是高并发下的近似值。

使用 `ConcurrentHashMap` 有两条红线必须牢记：第一，**key 和 value 都不允许为 `null`**（因为并发环境下 `get(k)` 返回 `null` 存在二义性，你无法通过再调一次 `containsKey(k)` 来判断到底是“原本就没这个 key”还是“存的值就是 null”，两次调用之间状态可能已被其他线程改写）；第二，它只保证**单个方法原子**，像 `if (!map.containsKey(k)) map.put(k, v)` 这种复合“先查后写”依然存在竞态，必须改用原子方法 `putIfAbsent`、`merge` 或 `computeIfAbsent`（且 `computeIfAbsent` 的加载回调里切忌再次操作同一个 map，否则可能引发桶锁死锁）。

另一类极具特色的并发容器是 **`CopyOnWriteArrayList`（写时复制列表）**。它底层持有一个 `volatile Object[]` 数组和一把互斥锁：每次写操作（`add`/`set`/`remove`）先加锁，把整个数组拷贝一份出来修改，改完后再把 `volatile` 引用原子切换过去；而读操作全程不加锁，直接读当前数组快照。它天生适合**读极多、写极少、列表体积不大**的场景（如事件监听器列表、动态白名单），绝不能用在高频写入或大集合上，否则每次写都全量拷贝会把内存和 GC 瞬间拖垮。

## fail-fast 与 fail-safe：边遍历边删除为什么会抛异常？

在增强 `for` 循环（底层编译为 `Iterator`）里直接调用集合自身的 `list.remove(x)`，经常会撞上 `ConcurrentModificationException`，这就是非线程安全集合的 **fail-fast（快速失败）** 机制。`ArrayList`、`HashMap` 内部都维护了一个结构修改计数器 `modCount`，创建迭代器时会拍下快照 `expectedModCount = modCount`，后续每次 `next()` 都会执行校验，一旦发现两者不等立刻抛异常。

单线程下安全删除的正确写法有两种：要么显式调用迭代器自己的 `it.remove()`（它会在删除后同步修正 `expectedModCount`），要么直接用更简洁的 **`list.removeIf(this::shouldRemove)`**（底层做批量位图标记并一次性前移，既安全又比反复挪位高效得多）。如果按传统 `for (int i = 0; ...)` 正向删除，还会因为后面元素左移导致下标错位漏删。

需要明确的是，fail-fast 只是“尽力而为”的防误用哨兵，**它不是并发安全保证**；真正需要并发读写遍历时，应依赖 `CopyOnWriteArrayList`、`ConcurrentHashMap` 这类基于快照或弱一致性迭代器的 **fail-safe** 容器——遍历期间即使其他线程修改了集合也不会抛异常，只是迭代器看到的是某个时刻的快照或弱一致视图。

最后附一张日常开发快速选型对照：

| 业务需求 | 优先推荐 | 避坑替代 |
| --- | --- | --- |
| 普通顺序列表 | `ArrayList`（预估容量） | 不要默认选 `LinkedList` |
| 去重与存在性判断 | `HashSet` / `LinkedHashSet` | 不要在大 `List` 上 `contains` |
| 按 ID 关联回填对象 | `HashMap`（批量查 + 转 Map） | 严禁双层 `for` 或循环查库 |
| 保留插入顺序 / 简易 LRU | `LinkedHashMap` | 避免手写易错双向链表 |
| 按键排序或范围档位匹配 | `TreeMap`（`NavigableMap`） | 不要每次全量过滤再排序 |
| 多线程并发 Map | `ConcurrentHashMap` | 严禁多线程共享 `HashMap` |
| 栈与双端队列 | `ArrayDeque` | 彻底弃用 `Stack` |
| 读多写极少的小列表 | `CopyOnWriteArrayList` | 不要对高频写列表盲用 COW |

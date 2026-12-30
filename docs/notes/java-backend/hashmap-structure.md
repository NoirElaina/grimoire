---
title: Java HashMap 结构
sidebarTitle: HashMap 结构
---

# Java HashMap 结构

学 `HashMap` 最怕只背一句“JDK 8 是数组 + 链表 + 红黑树”。真正到了排查线上问题或深挖源码时，考的是一整条严丝合缝的工程链路：一个 key 进来怎么算 hash、怎么定位到桶、撞桶了怎么挂、什么时候才转红黑树、什么时候触发扩容、扩容搬迁怎么做到不重算 hash，以及并发下到底错在哪。我们顺着源码主干一步步拆透。

## 整体数据结构与默认参数

`HashMap` 的底层骨架是一个名叫 `table` 的数组，数组的每一个槽位称作一个**桶（bucket）**，里面存放的是 `Node<K,V>` 节点（红黑树形态下是它的子类 `TreeNode<K,V>`）：

```java
static class Node<K,V> implements Map.Entry<K,V> {
    final int hash;   // 扰动后的 hash 值，缓存下来避免扩容和比对时重复计算
    final K key;      // 键引用，设为 final 暗示 key 应当不可变
    V value;          // 值引用，允许覆盖
    Node<K,V> next;   // 指向同桶的下一个冲突节点，串成单向链表
}
```

当不同的 key 算出相同的桶下标（哈希冲突）时，新节点会通过 `next` 指针挂成单向链表；如果某个桶的链表拉得太长，线性查找会退化到 $O(n)$，此时满足条件就会原地转成红黑树（`TreeNode`），把最坏查找压回 $O(\log n)$。

<NoteTree :nodes="[
  {
    name: 'Node<K,V>[] table（哈希桶数组，默认长度 16）',
    children: [
      { name: 'table[0]', note: 'null（空桶；若存在 key == null，其 hash 固定为 0，必落在此桶）' },
      { name: 'table[1]', note: 'Node(k1) -> Node(k9) -> Node(k17)（单向链表解决冲突）' },
      { name: 'table[2]', note: 'TreeNode(...)（红黑树根节点，最坏查询 O(log n)）' },
      { name: 'table[3]', note: 'Node(k3)（无冲突单节点）' }
    ]
  }
]" />

三个最基础的默认常量决定了初始状态：默认初始容量 `DEFAULT_INITIAL_CAPACITY = 16`，默认负载因子 `DEFAULT_LOAD_FACTOR = 0.75f`，扩容阈值 `threshold = capacity * loadFactor`（默认 `16 * 0.75 = 12`）。

## 扰动函数与 2 的幂容量

`put` 和 `get` 的第一步，都是调用静态方法 `hash(Object key)` 对 `key.hashCode()` 做一次二次加工：

```java
static final int hash(Object key) {
    int h;
    return (key == null) ? 0 : (h = key.hashCode()) ^ (h >>> 16);
}
```

为什么要多做一次 `h ^ (h >>> 16)`？紧接着看第二步的桶下标计算就明白了：

```java
index = (table.length - 1) & hash;
```

常规的取模运算 `hash % n` 涉及除法指令，CPU 开销远高于位运算。当且仅当数组长度 `n` 是 **2 的整数次幂** 时，`n - 1` 的二进制低位全为 `1`（如 `16 - 1 = 0000...1111`），此时 `(n - 1) & hash` 在数学上严格等价于 `hash % n`。正因如此，即便你写了 `new HashMap<>(20)`，底层 `tableSizeFor(int cap)` 也会通过五次无符号右移加按位或，把它向上取整到最近的 2 的幂——**32**。

但也正因为只用 `n - 1` 做掩码，当表还比较小（如 16 或 32）时，真正参与下标计算的只有 hash 值的**低 4~5 位**，高 16 位全被扔掉了。如果两个对象的 `hashCode()` 高位差别很大、低 4 位恰巧都是 `0101`，不扰动就会直接撞进同一个桶；把高 16 位无符号右移后与低 16 位做异或，相当于把高位特征混进低位，极大降低了低位碰撞概率。至于 `key == null`，扰动直接返回 `0`，所以 `HashMap` 允许一个 `null` key，且永远落在 0 号桶。

## `putVal` 核心链路与 `getNode` 查找

调用 `put(key, value)` 实际进入 `putVal` 方法，整条写入流程非常紧凑：

```java
final V putVal(int hash, K key, V value, boolean onlyIfAbsent, boolean evict) {
    Node<K,V>[] tab; Node<K,V> p; int n, i;
    // 1. 懒加载：table 未初始化时首次 put 才调用 resize() 分配数组
    if ((tab = table) == null || (n = tab.length) == 0)
        n = (tab = resize()).length;
    // 2. 目标桶为空，直接放入新 Node
    if ((p = tab[i = (n - 1) & hash]) == null)
        tab[i] = newNode(hash, key, value, null);
    else {
        Node<K,V> e; K k;
        // 3a. 桶头节点直接命中同一个 key
        if (p.hash == hash && ((k = p.key) == key || (key != null && key.equals(k))))
            e = p;
        // 3b. 已经是红黑树，委托 TreeNode.putTreeVal 走树插入
        else if (p instanceof TreeNode)
            e = ((TreeNode<K,V>)p).putTreeVal(this, tab, hash, key, value);
        else {
            // 3c. 普通链表，从头遍历到尾部执行尾插
            for (int binCount = 0; ; ++binCount) {
                if ((e = p.next) == null) {
                    p.next = newNode(hash, key, value, null);
                    // 插入前已有 7 个节点（binCount==7），插入后长度达到 8，尝试树化
                    if (binCount >= TREEIFY_THRESHOLD - 1)
                        treeifyBin(tab, hash);
                    break;
                }
                if (e.hash == hash && ((k = e.key) == key || (key != null && key.equals(k))))
                    break;
                p = e;
            }
        }
        // 命中旧 key，按需覆盖 value 并返回旧值
        if (e != null) {
            V oldValue = e.value;
            if (!onlyIfAbsent || oldValue == null)
                e.value = value;
            afterNodeAccess(e);
            return oldValue;
        }
    }
    ++modCount; // 结构性修改计数，用于迭代器 fail-fast 检测
    // 4. 先插入后扩容：size 超过 threshold 才触发 resize
    if (++size > threshold)
        resize();
    afterNodeInsertion(evict);
    return null;
}
```

这段源码里藏着四个容易答偏的细节：
- **懒加载分配**：`new HashMap<>()` 不会立刻申请 16 格数组，直到第一次 `put` 才由 `resize()` 真正分配内存。
- **先比 hash 再比 `equals`**：判断两个 key 是否相同，总是先用 `p.hash == hash` 做整数快速排异，再判断引用相等 `==` 或调用 `equals()`。`getNode(int hash, Object key)` 的查找逻辑完全对称：先看桶头节点，若不匹配则按红黑树（`getTreeNode`）或链表（顺着 `next`）查找。
- **自定义 key 的铁律**：正是因为查找同时依赖 `hashCode()` 和 `equals()`，任何自定义对象作为 key 都必须同时正确重写这两个方法（保证 `equals` 为 `true` 时 `hashCode` 必相等），而且参与计算哈希的字段必须**不可变**——如果把一个对象 `put` 进去后又调用 `key.setSkuId(3L)` 改了字段，下次 `get` 算出的 hash 会落到别的桶，原本的数据就再也查不到了，还会造成隐性内存泄漏。
- **钩子方法 `afterNodeAccess` / `afterNodeInsertion`**：在 `HashMap` 里它们是空实现，专门留给子类 `LinkedHashMap` 重写以维护双向访问链表和淘汰最老节点。

## 为什么树化阈值是 8、最小容量是 64、退化阈值是 6？

链表尾插后长度达到 `TREEIFY_THRESHOLD = 8` 时，并不会立刻转红黑树，而是先进入 `treeifyBin` 检查数组总容量：

```java
final void treeifyBin(Node<K,V>[] tab, int hash) {
    if (tab == null || tab.length < MIN_TREEIFY_CAPACITY) // 64
        resize(); // 容量不够 64，优先通过扩容把冲突打散，而不是急着树化
    else
        // 将该桶的 Node 链表转为 TreeNode 双向链表并构建红黑树
}
```

三个数字背后都有扎实的数学和工程考量：
- **为什么容量不到 64 先扩容？** 数组本身很小时（如 16、32）碰撞概率本来就高，扩一次容往往就能把挤在一起的 8 个节点均匀打散；况且一个 `TreeNode` 对象包含 `parent`、`left`、`right`、`prev`、`red` 等字段，内存占用接近普通 `Node` 的两倍，旋转变色也有额外开销。
- **为什么树化阈值偏偏选 8？** OpenJDK 源码注释里直接给出了**泊松分布**计算结果：在默认负载因子 0.75 且 `hashCode()` 分布良好的前提下，单个桶里节点数服从 $\lambda = 0.5$ 的泊松分布，链表达到 8 个节点的概率低至 `0.00000006`（约千万分之六）。换句话说，正常业务里几乎不会触发树化；红黑树并不是常规加速路径，而是专门用来给“写得很烂的 `hashCode`”或“恶意构造大量哈希碰撞的 HashDoS 攻击”兜底的。
- **为什么退化阈值是 6 而不是 7？** 扩容拆分红黑树时，如果某棵子树的节点数降到 `UNTREEIFY_THRESHOLD = 6` 以下，就会退化回普通链表。在 8 和 6 之间留出缓冲带 7，是为了防止节点数在临界点反复增删时发生“树化 -> 退化 -> 树化”的剧烈抖动。

## 扩容机制：不重算 hash 的高低位拆分

当 `++size > threshold` 触发 `resize()` 时，数组容量翻倍（`oldCap << 1`），阈值也随之翻倍。JDK 8 扩容迁移元素最精妙的地方在于**完全不需要重新计算每个元素的 hash，也不用重新取模**。

因为容量从 `oldCap` 翻倍到 `2 * oldCap`，掩码 `n - 1` 仅仅在二进制最高位多出了一个 `1`（恰好对应 `oldCap` 所在的那一位）。所以每个节点在新数组里的下标只有两种可能：
- 若 `(e.hash & oldCap) == 0`：该位为 0，新下标不变，依然留在原位置 `j`；
- 若 `(e.hash & oldCap) != 0`：该位为 1，新下标直接平移到 `j + oldCap`。

源码据此把原桶的一条链表顺着遍历拆成低位链表（`loHead / loTail`）和高位链表（`hiHead / hiTail`），遍历完一次性把 `loHead` 挂到 `newTab[j]`、把 `hiHead` 挂到 `newTab[j + oldCap]`。既省掉了大量哈希计算，又完整保留了链表节点的原有顺序——这就是容量必须为 2 的幂带来的第二个巨大红利。

在日常写代码时，如果提前知道大概要装多少条数据，务必在构造时按公式预留初始容量，避免批量写入期间反复 `resize()` 拷贝数组：

```java
// 预期装 expectedSize 条数据，除以 0.75 再加 1，保证装满前不触发扩容
Map<Long, ProductDO> map = new HashMap<>((int) (expectedSize / 0.75f) + 1);
```

## 并发隐患：从 JDK 7 死链到 JDK 8 数据丢失

`HashMap` 全程没有任何同步锁，绝不能在多线程共享写场景下使用。历史上最臭名昭著的事故是 **JDK 7 的并发扩容死链**：JDK 7 的链表插入和扩容迁移都采用**头插法**，两个线程同时执行 `transfer` 时，头插反转链表会让线程 1 手里过期的 `e` 和 `next` 指针与线程 2 反转后的新链交错，最终形成 `A.next = B` 且 `B.next = A` 的环形链表；一旦后续有线程 `get` 落到这个桶，就会死循环遍历把 CPU 打满 100%。

JDK 8 改为**尾插法 + `lo/hi` 拆分**后，保持了原有节点顺序，彻底根治了扩容成环死链的问题。但千万别误以为 JDK 8 的 `HashMap` 就线程安全了——多线程并发 `put` 依然会因为没有互斥而互相覆盖丢数据、导致 `size` 统计失真，或者读到扩容中间态。并发场景一律换成 `ConcurrentHashMap`。

顺带提两个高频关联点：一是 **`HashSet` 底层就是套了一层 `HashMap`**，调用 `set.add(e)` 本质是执行 `map.put(e, PRESENT)`（`PRESENT` 是一个静态 `Object` 占位对象），所以 `HashSet` 的去重和扩容特性与 `HashMap` 完全一致；二是用 Stream 的 `Collectors.toMap(ProductDO::getCategoryId, Function.identity())` 转 `HashMap` 时，遇到重复 key 会直接抛 `IllegalStateException`，只要 key 存在重复可能，务必补上第三个合并函数参数如 `(a, b) -> b`。

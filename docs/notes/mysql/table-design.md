---
title: MySQL 表设计规范
sidebarTitle: 表设计
---

# MySQL 表设计规范

一张表设计得好不好，上线第一周往往看不出来，等数据涨到几百万行、并发上来之后，所有偷过的懒都会加倍还回来：列表页越翻越慢、大字段拖垮缓冲池、逻辑删除撞上唯一索引、加个非空字段把线上锁住。好的表设计不是字段堆砌，而是提前把读写路径、并发冲突和未来演进全部装进结构里。

## 建表前的九步固定流程

不要一上来就敲 `create table orders (...);`。先写一份设计说明，把**表名、业务含义、主要写入、主要查询、并发风险、必要约束、必要索引**全部列出来。以订单表 `orders` 为例：

- **业务含义**：订单主表，一行代表一笔订单。
- **主要写入**：创建订单、支付成功、用户取消、超时关闭。
- **主要查询**：用户按 `create_time` 倒序分页看订单；根据 `order_no` 查详情；后台按 `status` 和 `create_time` 组合查；定时任务扫描待支付且已到关闭时间的订单。
- **并发风险**：支付和取消不能同时成功；订单号不能重复；超时取消不能重复回补库存。
- **必要约束与索引**：主键 `id`、唯一约束 `uk_orders_order_no`、`status` 条件更新、用户列表索引 `idx_orders_user_time`、超时扫描索引 `idx_orders_status_close_deadline`。

把建表过程收拢成九步闭环，就不会把“字段设计”和“索引设计”割裂开：

<NoteFlow :steps="[
  { title: '1. 定业务对象与生命周期', desc: '明确一行数据表达什么实体，以及它从创建、流转到终态的完整生命周期。' },
  { title: '2. 定写入与查询入口', desc: '盘点所有插入/更新入口，以及前台列表、详情、后台检索、定时任务各自的查询条件。' },
  { title: '3. 定唯一约束与字段类型', desc: '圈定必须由数据库兜底的业务唯一键，为金额、状态、时间、文本选定最紧凑准确的类型。' },
  { title: '4. 按 SQL 定索引与并发策略', desc: '让每个索引精确对应至少一条真实 SQL；明确乐观锁、状态机条件更新或库存条件扣减。' },
  { title: '5. 定迁移与演进策略', desc: '提前评估老数据回填、默认值、线上 Online DDL 影响以及未来的分片键预留。' }
]" />

举个直观例子：商品表里放 `category_id`，不是因为“商品有类目”这么简单，而是因为前台类目页要跑这条 SQL：

```sql
select id, product_name, main_image, min_sale_price
from products
where category_id = #{categoryId}
  and status = 1
order by sort desc, id desc
limit #{limit};
```

对应的联合索引自然就落成了 `key idx_products_category_status_sort (category_id, status, sort, id)`。如果一个字段既不展示、不参与过滤/排序、不参与状态流转，也不是唯一约束，它大概率现在就不该进表。

## 命名、主键与业务唯一约束

### 命名约定

表名和字段名统一使用**小写下划线**、完整业务名词（避免莫名其妙的缩写），例如 `users`、`orders`、`order_items`、`payment_orders`、`product_inventory`。避开 `t1`、`tb_order_info_detail_all`、`orderInfo`、`USER` 这类大小写混用或无意义命名（Linux 下 MySQL 默认表名区分大小写，混用会在跨平台部署时直接报错）。至于表名是否统一加 `t_` 前缀，团队内保持一致即可。

### 主键与业务单号分离

内部主键统一用无业务含义的 `bigint`（单库用 `id bigint primary key auto_increment`，分布式场景用雪花 ID `id bigint primary key`），满足稳定、简短、永不修改三个条件。不要拿手机号、邮箱、订单号当主键——因为 InnoDB 所有二级索引的叶子节点都要冗余存储主键值，主键越长所有索引越膨胀，且一旦修改主键等价于重写整行与全部二级索引。

订单表拆成内部主键 + 外部唯一业务单号是最标准的做法：

```sql
id bigint primary key auto_increment,
order_no varchar(64) not null,
unique key uk_orders_order_no (order_no)
```

`id` 负责数据库内部高效关联和索引组织，`order_no` 负责对外展示、客服查询和业务对账。

### 唯一索引兜住并发防重

凡是业务要求不能重复的字段，必须建唯一索引：

```sql
unique key uk_users_phone (phone)
unique key uk_orders_order_no (order_no)
unique key uk_user_coupon_order (user_id, order_id, coupon_type)
```

千万别指望代码里“先 `SELECT` 查不存在，再 `INSERT`”能防住并发：请求 A 和请求 B 同时查到不存在后都会插入成功。让数据库唯一索引做最后一道防线，Java 层捕获 Spring 统一翻译的 **`DuplicateKeyException`**（底层由 MySQL 错误码 `1062` `ER_DUP_ENTRY` 转换而来），再转成友好的业务异常提示给前端：

```java
try {
    userMapper.insert(user);
} catch (DuplicateKeyException exception) {
    throw new BusinessException("手机号已被注册");
}
```

## 字段类型、NULL 约束与审计字段

### 整数与状态

| 类型 | 适用场景 |
| --- | --- |
| `tinyint` | 状态码、小枚举、布尔标记（1 字节） |
| `int` | 普通计数、排序权重（4 字节） |
| `bigint` | 主键、用户 ID、订单 ID、库存流水 ID（8 字节） |

状态字段既可以用 `status tinyint not null comment '订单状态：1待支付 2已支付 3已取消'` 省空间，也可以用 `status varchar(32) not null comment 'PENDING_PAYMENT/PAID/CANCELED'` 换更强的可读性。无论选哪种，Java 侧都必须用枚举承接，并在状态流转时把前置状态写进 `UPDATE ... WHERE` 做条件更新。

### 金额

金额统一用 **`decimal(18, 2) not null`**，严禁使用 `double` / `float`（IEEE 754 二进制浮点数无法精确表示大部分十进制小数）。如果系统对财务精度或计算性能要求极高，也可以统一用“分”为单位存 **`amount_cent bigint not null`**，但前提是前后端接口和展示换算规则全链路统一。

### 时间

常规审计与节点时间统一用 `datetime`（`create_time`、`update_time`、`pay_time`、`cancel_time`）。一个容易忽略的工程细节是：**业务截止时间（如 `pay_expire_time`、`close_deadline_time`）建议在下单时直接算出具体时间点落库**，而不要每次查询或扫表时临时写 `createTime.plusMinutes(15)`——因为不同活动或不同商品类目未来很可能有不同的超时时长，落具体时间点既灵活又能直接走索引范围扫描。

### 字符串、大文本与 JSON

- **短字符串**：按业务上限设合理长度，如 `phone varchar(20)`、`order_no varchar(64)`、`email varchar(128)`、`avatar_url varchar(255)`。不要偷懒全写 `varchar(4000)`，虽然磁盘按实际字符长度存储，但在内存中排序、创建临时表以及计算索引最大字节数时，MySQL 会按声明上限预留空间，显著拉高内存消耗。
- **大文本（`text` / `longtext`）**：适合商品详情、富文本、错误堆栈、JSON 快照。在 InnoDB 16KB 数据页里，过长的大字段会触发**行溢出（Off-Page）**，页内只留 20 字节指针指向外部溢出页。因此必须把大字段拆到独立扩展表（如 `product` 放基础字段，`product_detail` 放大文本），列表页只查主表，详情页再按需查扩展表。
- **`json` 类型**：适合非核心配置、扩展属性、第三方回调原文（如 `callback_payload json null`），但**绝不把高频查询条件、核心状态、金额或强约束字段藏在 JSON 里**。

### `NOT NULL` 与默认值

能 `not null` 就尽量 `not null` 并设默认值（如 `deleted tinyint not null default 0`）。这不仅让 Java 映射减少空指针、让 `COUNT(col)` / `!=` / 索引统计更直觉，还能省去 InnoDB 行格式中为可空列维护 NULL 标志位的开销。确实表达“尚未发生或未填写”的字段才允许为 `NULL`，例如 `pay_time`、`cancel_time`、`remark`。切忌对同一个“空语义”混用 `null`、`''`、`0`、`'UNKNOWN'`。

### 审计字段与逻辑删除的唯一索引冲突

基础审计字段统一配齐 `create_time`、`update_time`（有后台操作再加 `create_by`、`update_by`）。至于逻辑删除（`deleted tinyint not null default 0`、`delete_time datetime null`），**并不是所有表都需要**——订单、支付流水这类核心财务事实表一般不删，而是靠状态机表达取消或关闭。

如果某张表既有逻辑删除，又有唯一索引（例如 `unique key uk_users_phone (phone)`），用户注销（`deleted = 1`）后想用同一个手机号重新注册就会触发唯一键冲突。根据业务策略有三种解法：

1. **业务不允许复用**：直接保留 `unique key uk_users_phone (phone)`。
2. **改成联合唯一 `(phone, deleted)`**：注意这只能容忍同一手机号最多被删一次，删第二次还是会撞上 `(phone, 1)`。
3. **删除时改写唯一字段（工程最常用）**：注销时把唯一字段拼上主键后缀释放原值：

```sql
update users
set deleted = 1,
    phone = concat(phone, '#deleted#', id)
where id = #{id};
```

或者更进一步，将 `deleted` 字段改为 `delete_token bigint not null default 0`（未删为 `0`，删除时设为当前行主键 `id`），配合 `unique key uk_users_phone_del (phone, delete_token)`，就能支持无限次注销重注册且不污染原手机号字段。

## 真实电商三张核心表的完整示范

### 1. 订单主表 `orders`

状态流转覆盖 `PENDING_PAYMENT -> PAID / CANCELED -> SHIPPED -> FINISHED`，支付时通过状态与截止时间双重条件更新兜住并发：

```sql
update orders
set status = 'PAID',
    pay_time = now(),
    update_time = now()
where id = #{orderId}
  and status = 'PENDING_PAYMENT'
  and pay_expire_time >= now();
```

完整建表 DDL：

```sql
create table orders (
    id bigint primary key auto_increment,
    order_no varchar(64) not null comment '订单号',
    user_id bigint not null comment '用户ID',
    status varchar(32) not null comment '订单状态',
    total_amount decimal(18, 2) not null comment '订单总金额',
    payable_amount decimal(18, 2) not null comment '应付金额',
    pay_expire_time datetime not null comment '用户支付截止时间',
    close_deadline_time datetime not null comment '后台关闭截止时间',
    pay_time datetime null comment '支付时间',
    cancel_time datetime null comment '取消时间',
    create_time datetime not null comment '创建时间',
    update_time datetime not null comment '更新时间',
    unique key uk_orders_order_no (order_no),
    key idx_orders_user_time (user_id, create_time),
    key idx_orders_status_close_deadline (status, close_deadline_time)
) engine = InnoDB default charset = utf8mb4 comment = '订单主表';
```

三条索引条条有据可查：`uk_orders_order_no` 负责按订单号点查并防重；`idx_orders_user_time` 负责用户订单列表倒序分页；`idx_orders_status_close_deadline` 负责定时任务扫描超时待关闭订单。如果一条索引说不出服务哪条 SQL，先别建。

### 2. 订单明细表 `order_items`

```sql
create table order_items (
    id bigint primary key auto_increment,
    order_id bigint not null comment '订单ID',
    product_id bigint not null comment '商品ID',
    product_name varchar(128) not null comment '下单时商品名快照',
    product_image varchar(255) null comment '下单时商品图快照',
    quantity int not null comment '购买数量',
    unit_price decimal(18, 2) not null comment '下单时单价',
    create_time datetime not null comment '创建时间',
    key idx_order_items_order_id (order_id)
) engine = InnoDB default charset = utf8mb4 comment = '订单明细表';
```

明细表特意冗余了 `product_name`、`product_image` 和 `unit_price` **商品快照**——因为商品之后可能改名、换图、调价，而订单记录的是“用户下单那一刻达成的交易契约”，绝不能每次查历史订单都去关联商品当前价格。

### 3. 支付单表 `payment_orders`

真实生产环境里，不要把支付状态直接耦合在订单表里一改了之，因为一笔订单可能多次发起支付尝试、跨不同支付渠道，还要承接第三方异步回调的幂等去重：

```sql
create table payment_orders (
    id bigint primary key auto_increment,
    payment_no varchar(64) not null comment '支付单号',
    order_id bigint not null comment '订单ID',
    user_id bigint not null comment '用户ID',
    amount decimal(18, 2) not null comment '支付金额',
    channel varchar(32) not null comment '支付渠道',
    status varchar(32) not null comment '支付状态',
    third_trade_no varchar(128) null comment '三方交易号',
    expire_time datetime not null comment '支付单过期时间',
    pay_time datetime null comment '支付成功时间',
    create_time datetime not null,
    update_time datetime not null,
    unique key uk_payment_orders_payment_no (payment_no),
    unique key uk_payment_orders_third_trade_no (third_trade_no),
    key idx_payment_orders_order_id (order_id),
    key idx_payment_orders_status_expire (status, expire_time)
) engine = InnoDB default charset = utf8mb4 comment = '支付单表';
```

`uk_payment_orders_payment_no` 保证我方支付单创建幂等，`uk_payment_orders_third_trade_no` 保证微信/支付宝回调幂等（MySQL 唯一索引允许多个 `NULL` 值，所以未支付时 `third_trade_no` 为 `NULL` 不会冲突，一旦写入真实三方单号就会严格去重）。

## 存量表变更、大表 DDL 与分片键预留

### 旧表加非空字段的三步安全法

已有数据的线上表，千万不要直接一条 `alter table orders add column pay_expire_time datetime not null;`（无默认值直接报错，有不合理默认值会污染历史语义，且可能触发全表重建锁表）。稳妥的做法分三步走：

```sql
-- 1. 先加可空列，让结构变更瞬间完成（MySQL 8.0 支持 ALGORITHM=INSTANT）
alter table orders
    add column pay_expire_time datetime null;

-- 2. 按业务规则分批回填历史数据（大表按主键区间分批，避免长事务与主从延迟）
update orders
set pay_expire_time = date_add(create_time, interval 15 minute)
where pay_expire_time is null;

-- 3. 确认无 NULL 后再收紧非空约束
alter table orders
    modify column pay_expire_time datetime not null;
```

### 大表 DDL 上线前必须核对的七件事

像 `alter table orders add index idx_status_time(status, create_time);` 在几千行小表上毫无感觉，但在千万级大表上可能带来剧烈磁盘 I/O、主从复制延迟，甚至因**元数据锁（MDL, Metadata Lock）** 与正在执行的慢查询互相阻塞，导致整张表的后续读写全部卡死。执行大表 DDL 前必须确认：表当前行数、MySQL 具体版本、该变更是否支持 Online DDL（`INSTANT` / `INPLACE` 还是退化为 `COPY`）、是否会阻塞读写、是否安排在低峰期、是否有回滚预案、数据回填是否分批限速（超千万级大表可考虑 `gh-ost` 或 `pt-online-schema-change`）。

### 分库分表前的克制预留

业务早期不要为了“以后可能分库分表”过度设计，但可以在核心表里提前保留未来极可能成为分片键的字段：**`user_id`、`tenant_id`、`order_no`、时间字段、以及趋势递增的 `bigint` 主键或分布式 ID**。比如未来按用户分片，订单表里必须提前有 `user_id bigint not null`；未来做多租户 SaaS，必须有 `tenant_id bigint not null`，避免真到拆库那天发现核心表里没有分片路由键。

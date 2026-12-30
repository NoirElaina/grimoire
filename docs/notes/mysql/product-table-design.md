---
title: 商品表设计
sidebarTitle: 商品表设计
---

# 商品表设计

刚开始做电商项目时，很容易把商品设计成一张只有 `id、name、price、stock` 的单表。一旦真正接入多规格选择、列表页高并发浏览、秒杀扣库存、详情页图文展示和订单历史回溯，单表结构会立刻崩塌：大文本详情拖垮列表页的 InnoDB Buffer Pool，高并发扣库存的行锁把后台改商品名也一起堵死，SKU 价格和 SPU 价格彻底搅成一团。

正确的做法是从一开始就按**读写特征、数据体积、并发锁粒度**把商品领域拆成职责分明的几张表。

## 为什么必须拆表：先划清六块业务边界

| 表名 | 领域角色 | 典型例子 | 读写与并发特征 |
| --- | --- | --- | --- |
| `products` | **SPU**（标准产品单元，商品主信息） | iPhone 16 | 高频列表读、低频写；行必须轻量紧凑 |
| `product_skus` | **SKU**（最小库存单元，具体可售规格） | 黑色 / 256G | 详情页按 `product_id` 批量读，承载独立售价与规格 |
| `product_inventory` | **库存表** | 可售库存、锁定库存、已售库存 | **超高并发热点写**，独立拆表隔离行锁竞争 |
| `product_images` | **商品图片表** | 主图、轮播图、详情图 | 一对多结构，需按类型与权重排序 |
| `product_detail` | **商品大文本详情表** | 富文本 HTML、详细参数 JSON | 单行体积极大（易触发 InnoDB 行溢出），只在详情页按需读 |
| `categories` | **类目表** | 手机、电脑 | 树形低频变更，适合全量缓存 |

如果业务还处于极早期，图片和类目可以适当简化，但 **`products`、`product_skus`、`product_inventory`、`product_detail`** 这四块核心边界强烈建议从第一天就拆开。

## 1. 商品主表 `products`（SPU）

`products` 专门服务**类目列表页、搜索结果卡片和商家商品管理**，所有字段都围绕“轻量展示 + 高效筛选排序”设计：

```sql
create table products (
    id bigint primary key auto_increment comment '主键ID',
    product_no varchar(64) not null comment '商品编号，对外展示',
    category_id bigint not null comment '类目ID',
    brand_id bigint null comment '品牌ID',
    seller_id bigint not null comment '商家ID',
    product_name varchar(128) not null comment '商品名称',
    main_image varchar(255) null comment '商品主图',
    min_sale_price decimal(10, 2) not null comment '最低销售价，用于列表展示',
    max_sale_price decimal(10, 2) not null comment '最高销售价，用于列表展示',
    sale_count int not null default 0 comment '销量冗余',
    status tinyint not null comment '状态：0草稿，1上架，2下架，3删除',
    sort int not null default 0 comment '排序值',
    version int not null default 0 comment '版本号',
    create_time datetime not null comment '创建时间',
    update_time datetime not null comment '更新时间',
    unique key uk_products_product_no (product_no),
    key idx_products_category_status_sort (category_id, status, sort, id),
    key idx_products_seller_status_time (seller_id, status, create_time),
    key idx_products_status_time (status, create_time)
) engine = InnoDB default charset = utf8mb4 comment = '商品主表';
```

几个关键字段的设计意图非常值得细看：

| 字段 | 为什么放进主表 |
| --- | --- |
| `product_no` | 对外暴露的商品编号，保护内部自增主键不泄露业务规模 |
| `category_id` / `seller_id` | 分别支撑 C 端类目筛选和 B 端商家后台管理 |
| `min_sale_price` / `max_sale_price` | **反范式冗余价格区间**：列表页直接展示“￥5999 起”，彻底避免每次刷列表都去 `JOIN product_skus` 做 `MIN()`/`MAX()` 聚合 |
| `sale_count` | 列表按销量排序的高频字段，通常通过 MQ 或定时任务异步累加，避免下单事务直接锁商品主表 |
| `status` | 明确承载状态流转（`0 草稿 -> 1 上架 <-> 2 下架 -> 3 删除`），上架用条件更新防非法跳转 |
| `version` | 乐观锁版本号，防止运营后台两个编辑同时保存互相覆盖 |

比如运营上架商品，用条件更新守住状态机边界：

```sql
update products
set status = 1,
    update_time = now()
where id = #{productId}
  and status in (0, 2);
```

## 2. 规格表 `product_skus`（SKU）

SKU 才是用户真正加入购物车、下单结算和计价的最小实体：

```sql
create table product_skus (
    id bigint primary key auto_increment comment 'SKU ID',
    product_id bigint not null comment '商品ID',
    sku_no varchar(64) not null comment 'SKU编号',
    sku_name varchar(128) not null comment 'SKU名称',
    spec_json json not null comment '规格JSON，如颜色、容量',
    sale_price decimal(10, 2) not null comment '销售价',
    market_price decimal(10, 2) null comment '划线价',
    status tinyint not null comment '状态：0禁用，1启用',
    create_time datetime not null comment '创建时间',
    update_time datetime not null comment '更新时间',
    unique key uk_product_skus_sku_no (sku_no),
    key idx_product_skus_product_status (product_id, status)
) engine = InnoDB default charset = utf8mb4 comment = '商品SKU表';
```

这里用 `spec_json` 存规格键值对（如 `{"颜色":"黑色","容量":"256G"}`），是因为不同类目（手机、衣服、生鲜）的规格维度千差万别，而详情页绝大多数查询是按 `product_id` 一次性拉出该商品下的全部 SKU 交给前端渲染选择面板，不需要按 JSON 内部字段建复杂索引。如果未来业务需要“按黑色 + 256G 全站筛选商品”，应另建标准化的规格属性关系表或同步到 Elasticsearch 检索，而不要指望靠 MySQL 扫 JSON。

## 3. 独立库存表 `product_inventory`

把库存从 `product_skus` 里单独拆出来，是高并发电商库设计里最关键的一刀：

```sql
create table product_inventory (
    id bigint primary key auto_increment comment '主键ID',
    sku_id bigint not null comment 'SKU ID',
    available_stock int not null comment '可售库存',
    locked_stock int not null default 0 comment '锁定库存',
    sold_stock int not null default 0 comment '已售库存',
    version int not null default 0 comment '版本号',
    create_time datetime not null comment '创建时间',
    update_time datetime not null comment '更新时间',
    unique key uk_product_inventory_sku (sku_id)
) engine = InnoDB default charset = utf8mb4 comment = '商品库存表';
```

底层收益非常直接：**第一，读写隔离**——商品改标题、改划线价走 `products`/`product_skus`，秒杀扣库存只锁 `product_inventory` 里极短的一行，彼此互不阻塞；**第二，单行极小**——一个 16KB 的 InnoDB 数据页能装下几百条库存记录，Buffer Pool 缓存效率极高；**第三，三态分明**——把库存拆成 `available_stock`（可售）、`locked_stock`（下单未支付占用）、`sold_stock`（已支付实扣），超时关单时把 `locked_stock` 回补给 `available_stock`，账目永远清清楚楚。

下单锁库存严禁“先查再扣”（请求 A 和 B 同时查到库存为 1 都会放行导致超卖），必须用一条条件 `UPDATE` 原子完成：

```sql
update product_inventory
set available_stock = available_stock - #{count},
    locked_stock = locked_stock + #{count},
    update_time = now()
where sku_id = #{skuId}
  and available_stock >= #{count};
```

受影响行数返回 `1` 表示锁定成功，返回 `0` 表示库存不足或并发扣减失败。

## 4. 图片表 `product_images` 与详情表 `product_detail`

```sql
create table product_images (
    id bigint primary key auto_increment comment '主键ID',
    product_id bigint not null comment '商品ID',
    image_url varchar(255) not null comment '图片地址',
    image_type tinyint not null comment '类型：1主图，2轮播图，3详情图',
    sort int not null default 0 comment '排序值',
    create_time datetime not null comment '创建时间',
    key idx_product_images_product_type_sort (product_id, image_type, sort)
) engine = InnoDB default charset = utf8mb4 comment = '商品图片表';

create table product_detail (
    id bigint primary key auto_increment comment '主键ID',
    product_id bigint not null comment '商品ID',
    detail_html mediumtext null comment '详情富文本',
    param_json json null comment '参数JSON',
    create_time datetime not null comment '创建时间',
    update_time datetime not null comment '更新时间',
    unique key uk_product_detail_product (product_id)
) engine = InnoDB default charset = utf8mb4 comment = '商品详情表';
```

图片拆表是因为一个商品有多张不同用途的图片且需要排序，而列表页只要主表里冗余的一张 `main_image`；详情表拆出 `mediumtext` 富文本，则是为了防止大字段触发 InnoDB **行溢出（Off-Page）**，让主表每页能装下更多商品记录，直接保护高频列表页的磁盘 I/O 与缓冲池命中率。

## 典型查询路径：列表单表走索引，详情拆四条 SQL

### 列表页：单表精确命中联合索引

```sql
-- C 端类目商品列表 -> 命中 idx_products_category_status_sort(category_id, status, sort, id)
select id, product_no, product_name, main_image, min_sale_price, sale_count
from products
where category_id = #{categoryId}
  and status = 1
order by sort desc, id desc
limit #{limit};

-- B 端商家后台列表 -> 命中 idx_products_seller_status_time(seller_id, status, create_time)
select id, product_no, product_name, status, create_time
from products
where seller_id = #{sellerId}
  and status = #{status}
order by create_time desc
limit #{offset}, #{limit};
```

### 详情页：四条精准点查胜过一张大联表

```sql
select * from products where id = #{productId};
select * from product_skus where product_id = #{productId} and status = 1;
select * from product_images where product_id = #{productId} order by image_type, sort;
select * from product_detail where product_id = #{productId};
```

不要试图把这四张表写成一个巨型 `LEFT JOIN`——`product_skus` 和 `product_images` 都是相对主表的一对多关系，一旦联表会产生笛卡尔乘积放大行数（比如 6 个 SKU × 10 张图 = 60 行重复的大文本 `detail_html`），瞬间把网络带宽和内存打爆。拆成四条按索引定位的短 SQL，不仅单条极快，而且天然适合分粒度缓存（比如商品基础信息缓存 10 分钟，库存单独走实时接口或短缓存）。

## 下单时必须固化商品快照

订单明细表 `order_items` 绝不能只存 `product_id` 和 `sku_id`，必须把成交那一刻的商品快照一并落库：

```sql
product_name varchar(128) not null comment '下单时商品名快照',
sku_name varchar(128) not null comment '下单时SKU名快照',
product_image varchar(255) null comment '下单时商品图快照',
sale_price decimal(10, 2) not null comment '下单时成交单价'
```

商品后续随时会改名、换图、调价甚至下架删除，但订单记录的是“交易达成那一瞬间的历史契约”，绝不能靠回查商品表当前值来展示历史订单。字段规范、拆表查询与缓存落地可以结合 [MySQL 表设计规范](/notes/mysql/table-design)、[MySQL 多表联查](/notes/mysql/multi-table-join) 和 [商品详情查询与缓存案例](/notes/java-backend/product-detail-cache-case) 一并对照。

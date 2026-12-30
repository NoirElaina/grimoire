---
title: RedisTemplate JSON 序列化配置
sidebarTitle: RedisTemplate 配置
---

# RedisTemplate JSON 序列化配置

Spring Data Redis 默认提供的 `RedisTemplate` 如果直接拿来用，存进 Redis 的 key 和 value 全是 Java 原生二进制序列化结果，在客户端里看到的是一串类似 `\xac\xed\x00\x05sr...` 的乱码（`\xac\xed\x00\x05` 正是 Java 对象序列化流的魔数头）。

把序列化切换为 **String Key + JSON Value**，核心要解决五个实际痛点：Redis 里直接可读、线上排障能用命令行查数据、类结构微调不至于瞬间反序列化崩溃、避开 JDK 原生反序列化安全漏洞、以及跨语言服务（Go / Python / Node）能直接读取同一份缓存。

## 标准配置代码（注意 Spring Boot 3 与 4 的差异）

下面这版适用于 **Spring Boot 4 / Spring Data Redis 4.x**（Jackson 3 迁移到了 `tools.jackson.databind` 包，序列化器类名变为 `GenericJacksonJsonRedisSerializer`）：

```java
package org.example.flashmart.common.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.core.RedisTemplate;
import org.springframework.data.redis.serializer.GenericJacksonJsonRedisSerializer;
import org.springframework.data.redis.serializer.RedisSerializer;
import org.springframework.data.redis.serializer.StringRedisSerializer;
import tools.jackson.databind.ObjectMapper;

@Configuration
public class RedisConfig {

    @Bean
    public RedisTemplate<String, Object> redisTemplate(RedisConnectionFactory connectionFactory,
                                                       ObjectMapper objectMapper) {
        RedisSerializer<String> stringSerializer = new StringRedisSerializer();
        GenericJacksonJsonRedisSerializer jsonSerializer =
            new GenericJacksonJsonRedisSerializer(objectMapper);

        RedisTemplate<String, Object> template = new RedisTemplate<>();
        template.setConnectionFactory(connectionFactory);
        template.setKeySerializer(stringSerializer);
        template.setHashKeySerializer(stringSerializer);
        template.setValueSerializer(jsonSerializer);
        template.setHashValueSerializer(jsonSerializer);
        template.afterPropertiesSet();
        return template;
    }
}
```

如果项目仍在 **Spring Boot 3 / Spring Data Redis 3.x**，依赖的是 Jackson 2，对应写法为：

```java
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.data.redis.serializer.GenericJackson2JsonRedisSerializer;

template.setValueSerializer(new GenericJackson2JsonRedisSerializer(objectMapper));
template.setHashValueSerializer(new GenericJackson2JsonRedisSerializer(objectMapper));
```

::: warning 弃用提醒
`GenericJackson2JsonRedisSerializer` 从 Spring Data Redis 4.0 起已标记弃用并准备移除，新项目不要继续沿用。
:::

配置生效后，写入 Redis 的数据会变成可读的 JSON，并且携带 `@class` 类型元信息：

```json
{
  "@class": "org.example.flashmart.user.vo.UserVO",
  "id": 10001,
  "username": "alice"
}
```

## 核心组件与四个序列化槽位拆解

`RedisTemplate` 本身不直接建立网络连接，而是把连接管理、序列化转换和命令执行分层解耦。

<NoteTree :nodes="[
  {
    name: 'RedisTemplate<String, Object>',
    tag: '核心模板类',
    note: '所有 opsForValue / opsForHash 等操作最终都会经过它的连接工厂和序列化器',
    children: [
      { name: 'RedisConnectionFactory', tag: '连接层', note: '由 Spring Boot 自动装配，底层默认是 Lettuce（基于 Netty 共享单条长连接，线程安全）' },
      { name: 'keySerializer', tag: 'StringRedisSerializer', note: '控制普通 Key 的编码，保证 Redis 里看到的是 flashmart:user:profile:10001 而不是乱码' },
      { name: 'hashKeySerializer', tag: 'StringRedisSerializer', note: '控制 Hash 结构里 field 的编码，如 HSET flashmart:user:10001 username alice 中的 username' },
      { name: 'valueSerializer', tag: 'GenericJacksonJsonRedisSerializer', note: '控制普通 Value（String/List/Set/ZSet 元素）的 JSON 序列化与反序列化' },
      { name: 'hashValueSerializer', tag: 'GenericJacksonJsonRedisSerializer', note: '控制 Hash 结构里每个 field 对应值的 JSON 序列化' },
      { name: 'afterPropertiesSet()', tag: 'InitializingBean 钩子', note: '校验 connectionFactory 非空，并为未显式指定的序列化槽位补齐默认实现；手动 new 模板时建议显式调用' }
    ]
  }
]" />

对应的基础连接配置通常放在 `application.yml` 中，Spring Boot 会据此自动构建 `RedisConnectionFactory`：

```yaml
spring:
  data:
    redis:
      host: localhost
      port: 6379
      timeout: 2s
```

### 为什么注入 Spring 管理的 `ObjectMapper`，以及何时必须 `copy()`

直接注入 Spring 容器里的 `ObjectMapper`（Spring Boot 4 为 `tools.jackson.databind.ObjectMapper`，Spring Boot 3 为 `com.fasterxml.jackson.databind.ObjectMapper`），可以免费复用全项目的序列化规则：比如已自动注册的 Java Time 模块（让 `LocalDateTime` 正常序列化而不是报错）、全局枚举策略、日期格式和字段命名策略。

但这里有一条铁律：**绝对不要在配置方法里直接修改注入进来的全局 `objectMapper`**，否则会污染所有 Controller 的 HTTP JSON 返回格式。

如果你需要给 Redis 开启额外的类型信息（Default Typing）、特殊 null 处理或定制字段策略，必须先复制一份独立的实例：

```java
ObjectMapper redisObjectMapper = objectMapper.copy();
GenericJacksonJsonRedisSerializer serializer =
    new GenericJacksonJsonRedisSerializer(redisObjectMapper);
```

- 只复用已有规则：可以直接传入全局 `ObjectMapper`。
- 要改任何序列化行为：先 `copy()`，再改副本。

## 常见读写用法与类型还原的坑

### 基础操作示例

```java
// 1. 普通对象缓存
String key = "flashmart:user:profile:" + userId;
redisTemplate.opsForValue().set(key, userVO, Duration.ofMinutes(10));

Object cached = redisTemplate.opsForValue().get(key);
if (cached instanceof UserVO user) {
    return user;
}

// 2. Hash 结构缓存
String cartKey = "flashmart:cart:" + userId;
redisTemplate.opsForHash().put(cartKey, skuId.toString(), cartItemVO);
redisTemplate.expire(cartKey, Duration.ofDays(7));

// 3. 计数器
String limitKey = "flashmart:limit:login:" + mobile;
Long count = redisTemplate.opsForValue().increment(limitKey);
if (count != null && count == 1) {
    redisTemplate.expire(limitKey, Duration.ofMinutes(5));
}
```

注意计数器存的是纯数字，不要和 JSON 对象共用同一个 Key。

### 最经典的异常：`LinkedHashMap cannot be cast to class UserVO`

`RedisTemplate<String, Object>` 最大的代价在于：写进去时是泛化的 `Object`，读出来也只能先按 `Object` 接收。Jackson 在反序列化一个目标类型为 `Object.class` 的 JSON 字符串时，如果 JSON 里没有 `@class` 这样的多态类型标记，Jackson 根本不知道该实例化哪个 Java 类，只能退而求其次返回一个 `LinkedHashMap`。

线上遇到 `class java.util.LinkedHashMap cannot be cast to class UserVO`，按这个顺序排查：

1. 直接用 `redis-cli GET key` 看原始值里有没有 `@class` 字段。
2. 检查是不是传入了自定义 `ObjectMapper`，把 `GenericJacksonJsonRedisSerializer` 默认开启的多态类型配置给覆盖丢了。
3. 检查是不是老版本代码用别的序列化方式写进去的残留旧数据（清理旧 key 即可）。
4. 检查不同微服务之间是不是各自配了一套不一致的序列化器，却在读写同一个 Redis key。

如果某个缓存的类型本来就是固定的，其实更稳妥、也更省存储空间（不用每条 JSON 都存一长串全限定类名 `@class`）的做法是直接用 `StringRedisTemplate` 手动序列化：

```java
String json = stringRedisTemplate.opsForValue().get(key);
UserVO user = objectMapper.readValue(json, UserVO.class);
```

### 防穿透时的 null 值缓存

为了防止缓存穿透，经常需要给查不到的 ID 写入一个短 TTL 的空值占位。**不要直接往 Redis 里塞 Java `null`**——真实 `null` 极容易和“key 不存在”混淆，不同序列化器对 `null` 的处理也各不相同（如果用 `GenericJacksonJsonRedisSerializer` 的空值序列化能力且自定义了 `ObjectMapper`，还需留意 null value serializer 是否正确注册）。

更清晰的做法是用明确的业务占位标记：

```java
private static final String NULL_VALUE = "__NULL__";

redisTemplate.opsForValue().set(key, NULL_VALUE, Duration.ofMinutes(1));
```

排查线上数据时一眼就能看出“这是刻意缓存的空值”，而不是序列化出了问题。

## `RedisTemplate` 与 `StringRedisTemplate` 怎么选

项目里完全可以同时注入这两个 Bean，只要划清边界、绝不对同一个 Key 混写就行：

| 场景 | 推荐工具 | 原因 |
| :--- | :--- | :--- |
| key/value 都是纯字符串 | `StringRedisTemplate` | 零额外开销，存储紧凑 |
| 自己控制 JSON 序列化（固定类型） | `StringRedisTemplate + ObjectMapper` | 不依赖 `@class`，跨服务解耦，不会变 `LinkedHashMap` |
| 同一个模板需要存多种不同对象 | `RedisTemplate<String, Object>` | 自动带类型信息还原 |
| 计数器、分布式锁、限流、Lua 脚本 | `StringRedisTemplate` | 避免 JSON 双引号包裹导致数值命令（`INCR`）或 Lua 比较异常 |

## 其他高频踩坑速查

- **Key 可读但 Value 乱码**：只配了 `setKeySerializer`，漏配 `setValueSerializer` / `setHashValueSerializer`。
- **Hash Field 乱码**：漏配 `template.setHashKeySerializer(new StringRedisSerializer())`。
- **`LocalDateTime` 序列化报错**：自己手动 `new ObjectMapper()` 丢掉了 Spring Boot 自动注册的 Java Time 模块；改成注入 Spring 管理的 `ObjectMapper`。
- **同一个 Key 被不同类型覆盖**：例如 `redisTemplate` 往 `flashmart:user:10001` 写了 `UserVO`，另一处 `stringRedisTemplate` 又往同一个 key 写了 `"online"`。解法是 Key 命名必须带明确的数据语义，拆成 `flashmart:user:profile:10001` 和 `flashmart:user:online:10001`。

## 把 `RedisTemplate` 封装在业务边界后面

不要让业务 Service 到处散落 `redisTemplate.opsForValue().set(...)` 和硬编码的 key 字符串。先包一层通用的 `RedisCacheClient`：

```java
@Component
public class RedisCacheClient {

    private final RedisTemplate<String, Object> redisTemplate;

    public RedisCacheClient(RedisTemplate<String, Object> redisTemplate) {
        this.redisTemplate = redisTemplate;
    }

    public void set(String key, Object value, Duration ttl) {
        redisTemplate.opsForValue().set(key, value, ttl);
    }

    public Object get(String key) {
        return redisTemplate.opsForValue().get(key);
    }

    public void delete(String key) {
        redisTemplate.delete(key);
    }
}
```

更进一步，按领域模型做强类型封装，把 Key 生成、TTL 策略和类型强转全部收口在一个类里：

```java
@Component
public class UserCache {

    private final RedisTemplate<String, Object> redisTemplate;

    public UserCache(RedisTemplate<String, Object> redisTemplate) {
        this.redisTemplate = redisTemplate;
    }

    public void putProfile(Long userId, UserProfileVO profile) {
        redisTemplate.opsForValue().set(UserCacheKey.profile(userId), profile, Duration.ofMinutes(10));
    }

    public Optional<UserProfileVO> getProfile(Long userId) {
        Object value = redisTemplate.opsForValue().get(UserCacheKey.profile(userId));
        if (value instanceof UserProfileVO profile) {
            return Optional.of(profile);
        }
        return Optional.empty();
    }
}
```

这样业务层拿到的是强类型的 `Optional<UserProfileVO>`，就算以后底层从 `RedisTemplate<String, Object>` 切换成 `StringRedisTemplate + ObjectMapper`，也只需要改 `UserCache` 这一个文件。

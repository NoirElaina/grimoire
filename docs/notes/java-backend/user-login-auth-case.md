---
title: 用户登录鉴权案例
sidebarTitle: 登录鉴权案例
---

# 用户登录鉴权案例

登录鉴权远不只是“校验用户名和密码，对了就返回一串 Token”。真放到线上跑起来，你马上要面对一连串安全与工程问题：密码怎么存才不怕脱库？Token 过期了怎么无感续期？用户点退出登录或者后台把违规账号封禁了，怎么让已经发出去的 JWT 立刻失效？同一线程被 Tomcat 线程池复用时，怎么保证不会把 A 用户的登录态串给 B 用户？这个案例用一套完整的**注册、登录、请求鉴权、双 Token 刷新、退出与防爆破限流**链路，把这些关键环节一次串通。

## 整体架构：短 Access Token + Redis 长 Refresh Token

只签发一个 7 天有效期的纯无状态 JWT 是最常见的设计陷阱：一旦令牌泄露，攻击者可以畅行无阻 7 天；用户改密码、点退出或者被管理员封禁，服务端拿它毫无办法。更稳妥的工程方案是**双 Token 配合版本号**：

<NoteTree :nodes="[
  {
    name: '登录鉴权双 Token 体系',
    tag: '安全与性能折中',
    note: '用短期 JWT 承担高频鉴权，用服务端可控的 Redis 状态兜底吊销与续期',
    children: [
      { name: 'Access Token（JWT）', tag: '短 TTL：30 分钟', note: '携带 userId 与 tokenVersion，随每个业务请求放在 Authorization: Bearer 头里' },
      { name: 'Refresh Token（随机串）', tag: '长 TTL：7 天', note: '高熵随机字符串存于 Redis，专门用于换取新令牌；支持单设备退出和一次性轮换' },
      { name: 'token_version（版本戳）', tag: '全端强退开关', note: '存表并可缓存在 Redis，修改密码或全端下线时 +1，所有旧 Access Token 瞬间失效' },
      { name: 'AuthInterceptor + UserContext', tag: 'ThreadLocal 隔离', note: '请求进入前解析校验并写入 ThreadLocal，afterCompletion 强制清理防串号' }
    ]
  }
]" />

关于 JWT 的底层签名算法、Payload 规范和密钥轮换，可以配合 [JWT 鉴权设计笔记](./jwt-auth.md) 一起看。

## 用户表设计与安全注册

用户表 `user_account` 里最关键的四个字段是 `password_hash`、`status`、`token_version` 以及用户名和手机号上的唯一索引：

```sql
CREATE TABLE user_account (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    username VARCHAR(64) NOT NULL,
    mobile VARCHAR(32) NOT NULL,
    password_hash VARCHAR(100) NOT NULL,
    status VARCHAR(32) NOT NULL,
    token_version INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY uk_user_account_username (username),
    UNIQUE KEY uk_user_account_mobile (mobile)
);
```

注册接口 `POST /api/auth/register` 在 Controller 层用 `@Valid` 做基础参数校验后交给 `AuthService.register`：

```java
@Transactional(rollbackFor = Exception.class)
public Long register(RegisterCommand command) {
    if (userMapper.existsByUsername(command.username())) {
        throw new BizException(ErrorCode.USERNAME_EXISTS);
    }
    if (userMapper.existsByMobile(command.mobile())) {
        throw new BizException(ErrorCode.MOBILE_EXISTS);
    }

    UserAccountDO user = new UserAccountDO();
    user.setUsername(command.username());
    user.setMobile(command.mobile());
    // 使用 BCryptPasswordEncoder 等自带随机盐的慢哈希算法，绝不存明文或普通 MD5
    user.setPasswordHash(passwordEncoder.encode(command.password()));
    user.setStatus(UserStatus.NORMAL.name());
    user.setTokenVersion(0);
    userMapper.insert(user);
    return user.getId();
}
```

这里有两点要注意：一是密码必须用 `BCryptPasswordEncoder` / Argon2 这类带随机盐且计算成本可控的单向哈希算法，绝不能用无盐 MD5/SHA256；二是代码里的 `existsByUsername` 只能挡住正常请求，并发注册同一个用户名时必须依靠 `uk_user_account_username` 和 `uk_user_account_mobile` 唯一索引做最终防线，并在全局异常处理器里把 `DuplicateKeyException` 翻译成友好的业务提示。

## 登录、防爆破限流与双 Token 签发

登录接口 `POST /api/auth/login` 的执行顺序非常讲究：**先查失败限流 -> 查账号并比对密码哈希 -> 检查账号状态 -> 清理失败计数 -> 签发双 Token**。

```java
public LoginTokenVO login(LoginCommand command) {
    checkLoginRateLimit(command.account());

    UserAccountDO user = userMapper.selectByAccount(command.account());
    if (user == null || !passwordEncoder.matches(command.password(), user.getPasswordHash())) {
        recordLoginFailure(command.account());
        // 统一返回模糊错误，严禁暴露“账号不存在”还是“密码错误”，防止撞库枚举
        throw new BizException(ErrorCode.ACCOUNT_OR_PASSWORD_ERROR);
    }

    if (!UserStatus.NORMAL.name().equals(user.getStatus())) {
        throw new BizException(ErrorCode.USER_DISABLED);
    }

    clearLoginFailure(command.account());
    return issueTokens(user);
}
```

防爆破限流通过 Redis 记录 `flashmart:auth:login-failure:{account}` 的 10 分钟窗口失败次数，达到 5 次直接抛出 `LOGIN_TOO_FREQUENT`：

```java
private void recordLoginFailure(String account) {
    String key = AuthRedisKeys.loginFailure(account);
    Long count = stringRedisTemplate.opsForValue().increment(key);
    if (count != null && count == 1) {
        stringRedisTemplate.expire(key, Duration.ofMinutes(10));
    }
}
```

注意在极端情况下，如果 `increment` 执行成功但紧接着进程崩溃没来得及执行 `expire`，这个 Key 就会变成永不过期的“永久封禁”。生产环境应当用一小段 Lua 脚本把 `INCR` 和 `EXPIRE` 合并成原子操作。

校验通过后，`issueTokens` 同时生成短期 JWT 和长期随机 Refresh Token，并把 Refresh Token 写入 Redis（`flashmart:auth:refresh-token:{token} -> userId`，TTL 7 天）：

```java
public String createAccessToken(UserAccountDO user) {
    Instant now = Instant.now();
    return Jwts.builder()
        .subject(user.getId().toString())
        .claim("tokenVersion", user.getTokenVersion())
        .issuedAt(Date.from(now))
        .expiration(Date.from(now.plus(accessTokenTtl)))
        .signWith(secretKey)
        .compact();
}

private LoginTokenVO issueTokens(UserAccountDO user) {
    String accessToken = jwtTokenProvider.createAccessToken(user);
    String refreshToken = UUID.randomUUID().toString().replace("-", "");
    stringRedisTemplate.opsForValue().set(
        AuthRedisKeys.refreshToken(refreshToken),
        user.getId().toString(),
        refreshTokenTtl
    );
    return new LoginTokenVO(accessToken, accessTokenTtl.toSeconds(), refreshToken, refreshTokenTtl.toSeconds());
}
```

签名密钥 `secretKey` 必须从环境变量或配置中心注入，严禁硬编码提交到 Git；同时确保日志切面和网关日志不会把请求体里的 `password` 以及请求头里的 `Authorization` 打印出来。

## 拦截器鉴权与 `ThreadLocal` 上下文清理

业务请求到达 Controller 之前，由注册在 Spring MVC 链路上的 `AuthInterceptor`（执行时机详见 [过滤器与拦截器](./filter-interceptor.md) 与 [Spring MVC 请求链路](./spring-mvc-request-flow.md)）完成统一鉴权：

```java
public class AuthInterceptor implements HandlerInterceptor {

    private final JwtTokenProvider jwtTokenProvider;
    private final UserMapper userMapper;

    public AuthInterceptor(JwtTokenProvider jwtTokenProvider, UserMapper userMapper) {
        this.jwtTokenProvider = jwtTokenProvider;
        this.userMapper = userMapper;
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        String token = resolveBearerToken(request);
        if (!StringUtils.hasText(token)) {
            throw new BizException(ErrorCode.UNAUTHORIZED);
        }

        JwtUser jwtUser = jwtTokenProvider.parse(token);
        // 高并发生产场景可将 status 与 tokenVersion 缓存在 Redis，避免每次请求回查 DB
        UserAccountDO user = userMapper.selectById(jwtUser.userId());
        if (user == null || !UserStatus.NORMAL.name().equals(user.getStatus())) {
            throw new BizException(ErrorCode.UNAUTHORIZED);
        }
        if (!Objects.equals(user.getTokenVersion(), jwtUser.tokenVersion())) {
            throw new BizException(ErrorCode.UNAUTHORIZED);
        }

        UserContext.set(new CurrentUser(user.getId(), user.getUsername()));
        return true;
    }

    @Override
    public void afterCompletion(HttpServletRequest request,
                                HttpServletResponse response,
                                Object handler,
                                Exception ex) {
        // 关键：无论 Controller 正常返回还是抛异常，必须清理 ThreadLocal
        UserContext.clear();
    }
}
```

`afterCompletion` 里的 `UserContext.clear()` 绝不能省。Servlet 容器（Tomcat）用的是固定线程池，如果不清理，这个线程下一次处理一个公开接口或未覆盖上下文的请求时，就会意外读到上一个用户的身份信息，造成极其严重的数据越权串号（详见 [ThreadLocal 内存泄漏与线程复用](./threadlocal.md)）。

## 令牌刷新轮换与单端 / 全端退出

当 Access Token 过期（前端收到 401）时，客户端携带 Refresh Token 调用 `POST /api/auth/refresh` 换取一对新令牌：

```java
public LoginTokenVO refresh(String refreshToken) {
    String oldKey = AuthRedisKeys.refreshToken(refreshToken);
    String userIdText = stringRedisTemplate.opsForValue().get(oldKey);
    if (!StringUtils.hasText(userIdText)) {
        throw new BizException(ErrorCode.UNAUTHORIZED);
    }

    UserAccountDO user = userMapper.selectById(Long.valueOf(userIdText));
    if (user == null || !UserStatus.NORMAL.name().equals(user.getStatus())) {
        stringRedisTemplate.delete(oldKey);
        throw new BizException(ErrorCode.UNAUTHORIZED);
    }

    // 刷新令牌轮换（Rotation）：立即作废旧 Refresh Token，签发全新一对令牌
    stringRedisTemplate.delete(oldKey);
    return issueTokens(user);
}
```

在并发刷新更严格的场景里，可以用 Redis 的 `GETDEL`（Redis 6.2+）或 Lua 脚本把“读取并删除旧 Refresh Token”做成原子操作，保证同一个 Refresh Token 绝对只能成功刷新一次，一旦被重放就能立刻察觉异常。

退出登录则分两种粒度：

- **单设备退出（`POST /api/auth/logout`）**：删除 Redis 中对应的 `refreshToken` Key，当前设备的短期 Access Token 在剩余窗口自然过期（若需要立刻作废当前 Access Token，也可将其 `jti` 写入剩余 TTL 的黑名单）。
- **修改密码 / 踢下线全端退出（`logoutAll`）**：在事务内执行 `userMapper.increaseTokenVersion(userId)`（并同步更新或删除用户状态缓存）。因为所有已签发 Access Token 里都带着旧的 `tokenVersion`，下一次请求经过 `AuthInterceptor` 时版本号比对失败，所有终端立刻被迫重新登录。

把这套流程写完后，集成测试应当完整覆盖：正常注册与用户名/手机号并发重复拦截、错密失败计数与超限拦截、禁用账号拒绝登录、正常登录双 Token 签发、Access Token 过期拒绝访问、Refresh Token 换新且旧值立即作废、单端 `logout` 删 Refresh Token，以及 `tokenVersion` 递增后旧 Access Token 立刻失效。如果序列化用户信息到 Redis，也可以顺手核对 [RedisTemplate JSON 序列化配置](/notes/redis/redis-template-json.md) 避免默认 JDK 序列化乱码。

---
title: JWT 鉴权设计笔记
sidebarTitle: JWT 鉴权
---

# JWT 鉴权设计笔记

在前后端分离和微服务架构里，JWT（JSON Web Token）几乎成了无状态认证的默认选项，但线上出安全漏洞最频繁的也恰恰是 JWT——要么把敏感数据明文塞进 Payload，要么签一个 30 天的长期 Token 导致退出和封号根本管不住，要么没固定校验算法直接被 `alg: none` 或算法混淆攻破。把结构、双 Token 生命周期、Spring Security 接入和验签红线一次理清，才算真正把 JWT 用稳。

## 结构本质：编码不是加密，验签才是核心

一个标准 JWT 由英文句点 `.` 拼接三段字符串构成：`header.payload.signature`：

<NoteTree :nodes="[
  {
    name: 'JWT 三段式结构（header.payload.signature）',
    tag: 'Base64URL + 签名',
    note: '前两段仅是 Base64URL 编码，任何人都能直接解码查看明文；签名只防篡改，不防窥探',
    children: [
      { name: 'Header（头部）', tag: 'alg / typ', note: '声明签名算法与令牌类型，例如 {&quot;alg&quot;:&quot;HS256&quot;,&quot;typ&quot;:&quot;JWT&quot;}' },
      { name: 'Payload（载荷 / Claims）', tag: '标准 + 业务声明', note: '存放 sub、iss、aud、exp、jti、tenantId、rolesVersion 等轻量身份元数据' },
      { name: 'Signature（签名）', tag: '防篡改校验', note: '对 base64Url(header) + &quot;.&quot; + base64Url(payload) 使用密钥签名，内容改动哪怕 1 bit 验签即失败' }
    ]
  }
]" />

因为 Payload 完全公开透明，**绝对不要放密码、手机号、身份证号、银行卡号**，也不要把庞大的权限列表或频繁变化的用户资料全塞进去——否则一方面增大每个 HTTP 请求头体积，另一方面权限变更后旧 Token 里带的还是过期权限。

推荐的 Claims 集合精简且带全防线：

| 字段 | 含义与防线作用 |
| --- | --- |
| `iss` | 签发方（如 `mall-auth`），防止拿其他系统的 Token 混用 |
| `aud` | 目标受众（如 `mall-api`），防止 Token 被错误服务误收 |
| `sub` | 主体标识，通常放用户唯一 ID |
| `typ` | 令牌用途标识（`access` 或 `refresh`），防止把 Refresh Token 当 Access Token 直接调业务接口 |
| `jti` | Token 全局唯一 ID，用于高安全场景下的单令牌黑名单吊销与安全审计 |
| `tenantId` | 租户标识，支撑多租户数据隔离 |
| `rolesVersion` | 权限/令牌版本号，改密码、禁用账号或调整角色时递增，使旧 Token 立即失效 |
| `iat` / `exp` | 签发时间与硬过期时间戳 |

## 双 Token 分工、轮换刷新与主动吊销

为了兼顾无状态验签的高性能和服务端随时踢人下线的可控性，生产系统应当采用 **短 `Access Token` + 长 `Refresh Token`** 组合：

- **`Access Token`（10~30 分钟，管理后台更短）**：每次调接口放在 `Authorization: Bearer <token>` 请求头中，通常不落库，靠验签和短有效期控制风险；高风险操作可额外要求二次验证。
- **`Refresh Token`（7~30 天）**：只在刷新接口使用，**必须服务端可控**（存数据库或 Redis），并且**数据库里只存加盐哈希值** `sha256(raw_refresh_token + server_salt)`，防止拖库后明文泄露。表结构通常包含 `user_id`、`token_hash`（唯一索引）、`device_id`、`expires_at`、`revoked_at` 和 `created_at`。

刷新链路 `POST /auth/refresh` 应当执行**刷新令牌轮换（Rotation）**：校验旧 Refresh Token 有效且用户正常 -> 事务内吊销旧 Refresh Token -> 签发全新一对 Access Token 和 Refresh Token 返回。如果一个已被吊销的旧 Refresh Token 再次被拿来刷新，说明令牌极大概率已经泄露，风控策略应当直接吊销该设备甚至该用户的全部 Refresh Token 强制重登。

退出登录绝不只是让前端清掉本地存储：标准动作是前端删令牌 + 服务端吊销 `Refresh Token`；对安全等级极高的金融/后台系统，再把当前 `Access Token` 的 `jti` 写入 Redis 黑名单（Key `jwt:blacklist:{jti}`，TTL 设为该令牌剩余有效期秒数），而遇到改密码、封禁账号或角色变更时直接递增 `rolesVersion`，让该用户所有存量 Access Token 即刻失效。

在前端存储位置上，前后端分离项目可以把 `Access Token` 放在内存（或留意 `localStorage` 的 XSS 风险），将 `Refresh Token` 放在 `HttpOnly` + `Secure` + 合理 `SameSite` 的 Cookie 里（注意同步开启 CSRF 防护），App 与小程序则交由操作系统安全存储，严禁在客户端、网关或业务日志中打印明文 Token（必须脱敏为 `Authorization: Bearer eyJ...<masked>`）。

## Spring Security 6 接入：`SecurityFilterChain` 与 `JwtAuthenticationFilter`

引入 `spring-boot-starter-security` 后，面向无状态 API 的配置核心是关闭服务端 Session（`SessionCreationPolicy.STATELESS`），并将自定义 JWT 过滤器插在 `UsernamePasswordAuthenticationFilter` 之前：

```java
@Configuration
@EnableWebSecurity
public class SecurityConfig {

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http,
                                                   JwtAuthenticationFilter jwtAuthenticationFilter) throws Exception {
        return http
            // 纯 Bearer Token 鉴权可关闭 CSRF；若依赖浏览器 Cookie 携带凭证则切勿关闭
            .csrf(AbstractHttpConfigurer::disable)
            .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .authorizeHttpRequests(auth -> auth
                .requestMatchers("/auth/login", "/auth/refresh", "/actuator/health").permitAll()
                .anyRequest().authenticated()
            )
            .addFilterBefore(jwtAuthenticationFilter, UsernamePasswordAuthenticationFilter.class)
            .build();
    }
}
```

过滤器继承 `OncePerRequestFilter` 保证单次请求（即使内部 forward）只执行一次鉴权，且严守职责边界——**只提取、验签、构造 `Authentication` 写入 `SecurityContextHolder`，绝不在过滤器里做刷新 Token、查复杂权限树或写业务流水**：

```java
@Component
public class JwtAuthenticationFilter extends OncePerRequestFilter {

    private final JwtTokenService jwtTokenService;

    public JwtAuthenticationFilter(JwtTokenService jwtTokenService) {
        this.jwtTokenService = jwtTokenService;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain filterChain) throws ServletException, IOException {
        String token = resolveBearerToken(request);
        if (!StringUtils.hasText(token)) {
            // 未携带 Token 时放行给后续 Security 匿名/鉴权链路统一判定 401
            filterChain.doFilter(request, response);
            return;
        }

        try {
            LoginUser loginUser = jwtTokenService.parseAccessToken(token);
            UsernamePasswordAuthenticationToken authentication =
                new UsernamePasswordAuthenticationToken(loginUser, null, loginUser.authorities());
            authentication.setDetails(new WebAuthenticationDetailsSource().buildDetails(request));
            SecurityContextHolder.getContext().setAuthentication(authentication);
            filterChain.doFilter(request, response);
        } catch (JwtAuthException ex) {
            SecurityContextHolder.clearContext();
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            response.setCharacterEncoding(StandardCharsets.UTF_8.name());
            response.getWriter().write("{\"code\":\"TOKEN_INVALID\",\"message\":\"登录已失效\"}");
        }
    }
}
```

在 `JwtTokenService.parseAccessToken` 内部，除了验签与 `exp`，必须按顺序核验 `iss`、`aud`、`typ == "access"`、`jti` 是否命中黑名单，以及用户是否启用、当前 `rolesVersion` 是否一致。为了避免每次请求都回查 MySQL 抵消 JWT 性能优势，通常把用户启用状态与 `rolesVersion` 缓存在 Redis 里，并将状态变更时的缓存刷新纳入业务流程。

拿到 `LoginUser` 后，接口级权限通过 `@PreAuthorize("hasAuthority('user:create')")` 拦截（权限不足返回 `403 FORBIDDEN`），但**数据级越权校验仍必须在 Service 层显式执行**（例如校验 `Objects.equals(order.getTenantId(), loginUser.tenantId())`），方法权限只回答“能不能进这个接口”，不自动回答“能不能操作这条记录”。

如果架构是“独立认证中心统一签发 JWT + 众多业务微服务只负责验签”，优先直接引入 `spring-boot-starter-oauth2-resource-server`，用 `.oauth2ResourceServer(oauth2 -> oauth2.jwt(Customizer.withDefaults()))` 配合 `JwtDecoder` 和 `JwtAuthenticationConverter` 即可，无需每个服务重复手写 `JwtAuthenticationFilter`。

## 签名算法选型与致命验签漏洞防范

对称签名 **HS256** 签发与校验共用一把密钥，适合单体或极少量内部服务；一旦微服务数量变多，把同一把对称密钥分发给几十个下游服务，任何一台机器泄密都能伪造全站 Token。微服务和多系统共享登录态应首选非对称签名 **RS256**（或 EdDSA）：认证中心独占私钥签发，业务服务只拿公钥（最好通过 JWKS 端点定期拉取以支持密钥平滑轮换）验签。无论哪种算法，密钥都必须通过配置中心、KMS 或环境变量注入，严禁提交进 Git。

::: danger 验签时必须由服务端写死预期算法
JWT 头部的 `header.alg` 字段是客户端传上来的不可信输入，如果验签库轻信它来选择算法，会直接暴露两类高危漏洞：
1. **`alg: none` 攻击**：攻击者篡改 Payload 后把 `alg` 改成 `none` 并删掉签名段，宽松的解析器会跳过验签直接放行。
2. **算法混淆攻击（RS256 -> HS256）**：服务端本用 RS256，公钥本就是公开的；攻击者把 `alg` 改为 `HS256`，拿服务端公开的**公钥字符串当 HMAC 对称密钥**签出新 Token，若服务端跟着 `alg` 切到 HS256 验签，伪造令牌就会顺利通过！
:::

因此服务端解析代码必须硬编码锁定允许的签名算法，拒绝其他一切算法（包括 `none`）：

```java
// 服务端显式锁定只接受 HS256（RS256 同理锁定为 Jwts.SIG.RS256）
Jws<Claims> jws = Jwts.parser()
    .verifyWith(secretKey)
    .requireIssuer("mall-auth")
    .requireAudience("mall-api")
    .sig().add(Jwts.SIG.HS256).and()
    .build()
    .parseSignedClaims(token);
```

如果想看一套包含注册、防爆破登录、双 Token 刷新、拦截器鉴权和 `ThreadLocal` 清理的完整业务落地代码，可以继续阅读 [用户登录鉴权案例](./user-login-auth-case.md)。

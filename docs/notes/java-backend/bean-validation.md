---
title: Bean Validation 参数校验
sidebarTitle: Bean Validation
---

# Bean Validation 参数校验

前端校验只是为了用户体验，**后端接口入口的校验才是数据安全的真正防线**。如果把判空、长度、正则、数值范围全都手写成一堆 `if-else` 散落在 Controller 和 Service 里，代码会迅速臃肿且错误提示五花八门。Java 生态提供了标准的 Bean Validation 规范（JSR-380 / Jakarta Validation），配合 Spring Boot 的自动装配，只需声明式注解就能在请求进入业务方法前把非法数据拦下来，并返回稳定一致的错误码。

## 依赖引入与触发原理

在 Spring Boot 3+ 项目中，引入 `spring-boot-starter-validation`（底层默认集成 Hibernate Validator 作为校验引擎，包名已从早期的 `javax.validation` 迁移至 `jakarta.validation`）：

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-validation</artifactId>
</dependency>
```

对于 JSON 请求体，在 Request DTO 字段上声明约束注解，并在 Controller 方法参数前加上 **`@Valid`**（或 Spring 的 `@Validated`）即可触发校验：

```java
public record CreateUserRequest(
    @NotBlank(message = "用户名不能为空")
    @Size(max = 32, message = "用户名不能超过 32 个字符")
    String username,

    @NotBlank(message = "手机号不能为空")
    @Pattern(regexp = "^1\\d{10}$", message = "手机号格式不正确")
    String mobile,

    @NotBlank(message = "密码不能为空")
    @Size(min = 8, max = 64, message = "密码长度必须在 8 到 64 位之间")
    String password
) {}
```

```java
@PostMapping("/users")
public ApiResult<Long> create(@Valid @RequestBody CreateUserRequest request) {
    return ApiResult.success(userService.create(request));
}
```

背后的触发机制紧贴着 [Spring MVC 请求链路](/notes/java-backend/spring-mvc-request-flow)：当 `RequestResponseBodyMethodProcessor` 用 Jackson 把 JSON 反序列化成 `CreateUserRequest` 实例后，会检查参数上是否存在 `@Valid` 或 `@Validated` 注解；若存在，便调用 `WebDataBinder.validate()` 委托 `LocalValidatorFactoryBean` 执行字段校验，一旦有违规项，直接抛出 **`MethodArgumentNotValidException`**，根本不会进入 Controller 方法体。如果忘了在参数前加 `@Valid`，DTO 上写再多注解也不会自动生效。

## 常用内置约束注解与细微差别

实际写 DTO 时，最容易混淆的是 `@NotNull`、`@NotEmpty` 和 `@NotBlank` 三兄弟，以及 `@Size` 对 `null` 的默认放行行为：

| 注解 | 校验规则 | 常见注意点 |
| --- | --- | --- |
| `@NotNull` | 值不能为 `null` | 空字符串 `""` 和全空格 `"   "` 都能通过 |
| `@NotEmpty` | 集合、数组、字符串不能为 `null` 且长度大于 0 | 纯空格字符串 `"   "` 依然能通过 |
| `@NotBlank` | 仅用于 `CharSequence`，去除首尾空白后长度必须大于 0 | 字符串必填校验的首选 |
| `@Size(min, max)` | 字符串长度或集合/数组大小在闭区间内 | **值为 `null` 时默认放行**，必填需叠加 `@NotNull`/`@NotEmpty` |
| `@Min` / `@Max` | 整数数值上下界 | 常用于分页 `pageNo`（`>=1`）、`pageSize`（`1~100`） |
| `@DecimalMin` / `@DecimalMax` | 精确小数边界 | 常用于 `BigDecimal` 金额、折扣比例 |
| `@Positive` / `@PositiveOrZero` | 必须严格大于 0 / 大于等于 0 | 主键 ID、购买数量常用 |
| `@Pattern(regexp)` | 正则表达式匹配 | 避免写回溯复杂度过高的正则引发 ReDoS |
| `@Email` | 基础邮箱格式校验 | 仅做通用语法校验，发信可达性需业务验证 |
| `@Future` / `@Past` | 时间必须在当前时刻之后 / 之前 | 留意服务器与业务时区对齐 |

## 嵌套对象、Query/Path 参数与分组校验

### 嵌套对象与集合元素递归校验

当请求体包含子对象或集合元素时，**外层 `@Valid` 不会自动递归校验内部属性**，必须在嵌套字段和泛型参数位置显式标注 `@Valid`：

```java
public record CreateOrderRequest(
    @NotEmpty(message = "订单商品不能为空")
    List<@Valid OrderItemRequest> items,

    @NotNull(message = "收货地址不能为空")
    @Valid
    AddressRequest address
) {}
```

### Query 与 Path 参数校验

对于直接平铺在方法签名上的 `@RequestParam` 和 `@PathVariable`，需要在 Controller 类上标注 `@Validated`：

```java
@RestController
@RequestMapping("/api/products")
@Validated
public class ProductController {

    @GetMapping("/{productId}")
    public ApiResult<ProductDetailVO> detail(
            @PathVariable @Positive(message = "商品 ID 必须大于 0") Long productId) {
        return ApiResult.success(productService.getDetail(productId));
    }
}
```

需要注意不同 Spring 版本的底层差异：传统基于类级 `@Validated` 走的是 Spring AOP 的 `MethodValidationPostProcessor` 代理拦截，校验失败抛出的是 **`ConstraintViolationException`**；而 Spring Framework 6.1+（Spring Boot 3.2+）在 MVC 层内置了原生方法参数校验支持，可能会直接抛出 `HandlerMethodValidationException`。因此全局异常处理器要结合当前项目的 Spring Boot 版本做好对应捕获与自测验证。

### 分组校验的适用边界

如果新增和修改共用了同一个 DTO（例如更新时 `id` 必填、新增时不需要），可以定义两个空标记接口 `CreateGroup` 和 `UpdateGroup`，在字段注解上写 `groups = UpdateGroup.class`，并在 Controller 上改用支持分组的 Spring `@Validated(UpdateGroup.class)`（标准 `@Valid` 不支持指定分组）。但**千万不要滥用分组校验**——一旦同一个 DTO 上挂了三四个分组、字段互斥规则错综复杂，可读性会直线下降；拆分成独立的 `CreateProductRequest` 和 `UpdateProductRequest` 往往清晰十倍。

## 自定义校验注解

遇到内置注解覆盖不到的通用格式约束（比如校验字符串是否属于指定枚举类的合法枚举值），可以通过 `@Constraint` 搭配 `ConstraintValidator` 扩展：

```java
@Target({ElementType.FIELD, ElementType.PARAMETER})
@Retention(RetentionPolicy.RUNTIME)
@Constraint(validatedBy = EnumValueValidator.class)
public @interface EnumValue {
    Class<? extends Enum<?>> enumClass();
    String message() default "枚举值不合法";
    Class<?>[] groups() default {};
    Class<? extends Payload>[] payload() default {};
}
```

```java
public class EnumValueValidator implements ConstraintValidator<EnumValue, String> {

    private Set<String> values;

    @Override
    public void initialize(EnumValue annotation) {
        values = Arrays.stream(annotation.enumClass().getEnumConstants())
            .map(Enum::name)
            .collect(Collectors.toSet());
    }

    @Override
    public boolean isValid(String value, ConstraintValidatorContext context) {
        // 遵循 Bean Validation 惯例：null 放行，是否允许为空交由 @NotBlank 独立控制
        return value == null || values.contains(value);
    }
}
```

按照规范，`message`、`groups`、`payload` 三个属性是自定义约束注解的必选项，缺一不可。

## 全局异常收口与业务校验边界

校验失败抛出的异常，统一在 `@RestControllerAdvice` 中转换为稳定的错误码结构（详见 [统一异常与错误码](/notes/java-backend/exception-error-code)）：

```java
@ExceptionHandler(MethodArgumentNotValidException.class)
public ApiResult<Void> handleMethodArgumentNotValid(MethodArgumentNotValidException ex) {
    FieldError fieldError = ex.getBindingResult().getFieldErrors().stream().findFirst().orElse(null);
    String message = fieldError == null ? "参数错误" : fieldError.getDefaultMessage();
    return ApiResult.fail(ErrorCode.PARAM_INVALID, message);
}

@ExceptionHandler(ConstraintViolationException.class)
public ApiResult<Void> handleConstraintViolation(ConstraintViolationException ex) {
    String message = ex.getConstraintViolations().stream()
        .findFirst()
        .map(ConstraintViolation::getMessage)
        .orElse("参数错误");
    return ApiResult.fail(ErrorCode.PARAM_INVALID, message);
}
```

最后也是最重要的一条架构边界：**Bean Validation 只解决无状态的格式与范围问题，绝不要把有状态的业务规则硬塞进校验注解里**。手机号格式对不对、购买数量是不是大于 0、每页条数是不是超过 100，这些只看入参本身就能判定的规则放 DTO 注解；而商品是否上架、库存够不够、优惠券有没有被领过、订单是不是属于当前登录用户，这些需要查数据库、查 Redis 或结合登录态判断的业务规则，老老实实放到 Service 或专门的领域 Validator 组件里去校验，并在不满足时抛出明确的业务异常。

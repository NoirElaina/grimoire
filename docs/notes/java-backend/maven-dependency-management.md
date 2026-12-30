---
title: Maven 依赖管理
sidebarTitle: Maven 依赖管理
---

# Maven 依赖管理

很多开发者把 Maven 当成“复制 XML 坐标下载 jar 包的工具”，直到项目变大、模块变多，编译好好的代码一上线就报 `NoSuchMethodError`、`ClassNotFoundException` 或 `UnsupportedClassVersionError`，才意识到依赖管理就是 Java 工程的地基。

## `dependencyManagement` 与 BOM 版本矩阵

在标准的 Spring Boot 项目里，`<parent>` 继承了 `spring-boot-starter-parent`，它背后引入了 `spring-boot-dependencies` 这张庞大的 **BOM（Bill of Materials，物料清单）**，替我们锁定了 Spring Framework、Jackson、Tomcat、Hibernate Validator、Micrometer、Logback 等上百个组件彼此兼容的版本号。因此引入官方 starter 时**不要随手硬写 `<version>`**，否则极易打破版本矩阵引发隐蔽冲突。

引入第三方组件套件（如 MyBatis-Plus、Spring Cloud）时，同样应当使用 `<dependencyManagement>` 导入对方的 BOM：

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>com.baomidou</groupId>
            <artifactId>mybatis-plus-bom</artifactId>
            <version>3.5.14</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>com.baomidou</groupId>
        <artifactId>mybatis-plus-spring-boot3-starter</artifactId>
    </dependency>
</dependencies>
```

务必分清两者的边界：**`<dependencyManagement>` 只是一张“版本声明表”，绝不会实际把 jar 包引入 classpath**；只有写在 `<dependencies>` 里的坐标才会真正生效。同时不要在同一个 POM 里混用多个互相打架的 BOM（例如同时引入不兼容版本的 Spring Boot BOM 和 Spring Cloud BOM）。

## 依赖作用域（`scope`）与传递依赖仲裁

合理配置 `<scope>` 既能缩小打包体积，又能避免测试库和容器 API 污染运行期：

| `scope` | 生效阶段 | 典型代表 |
| --- | --- | --- |
| `compile`（默认） | 编译、测试、运行全阶段有效，且会向依赖方传递 | 业务核心库、Spring Boot Starter |
| `runtime` | 编译期不需要，测试和运行期才加载 | JDBC 驱动（如 `com.mysql:mysql-connector-j`） |
| `test` | 仅测试编译与运行期有效，绝不打进生产包 | `spring-boot-starter-test`、JUnit |
| `provided` | 编译和测试期有效，运行期由外部容器或 JDK 提供 | 传统 WAR 部署时的 Servlet API、Lombok |
| `import` | 仅用于 `<dependencyManagement>` 中导入 BOM | `spring-boot-dependencies`、`spring-cloud-dependencies` |

当项目引入 A，而 A 又依赖 B 时，B 就成为**传递依赖**。当多条路径同时引入同一个 jar 的不同版本时，Maven 按两条内置仲裁规则择一保留：**第一，路径最短优先（Nearest Definition Wins）**——离当前 POM 跳数越近的版本胜出；**第二，路径长度相同时，POM 中声明靠前者优先**。

遇到疑似版本冲突时，不要盲猜，直接用命令把依赖树拉出来看：

```bash
# 查看完整依赖树
mvn dependency:tree

# 精准过滤某个冲突库（如 Jackson）的所有引入路径与仲裁结果（-Dverbose 会显示被省略的冲突版本）
mvn dependency:tree -Dverbose -Dincludes=com.fasterxml.jackson.core
```

确认某个第三方库带入了不需要或冲突的旧版传递依赖（如老式 `commons-logging`）后，再精准使用 `<exclusions>` 排除。切忌为了“看着干净”随手排除，排除前务必确认是谁引入的、运行期有没有替代实现，并跑通启动与单测。

## 多模块父子工程与插件版本锁定

多模块后端项目通常采用一个 `<packaging>pom</packaging>` 的父工程统一管辖所有子模块（如 `flashmart-common`、`flashmart-api`、`flashmart-order`）：
- **版本收口**：所有第三方 BOM、公共依赖版本和构建插件版本一律集中在父 POM 的 `<dependencyManagement>` 和 `<pluginManagement>` 中；子模块只声明自己实际用到的坐标且不写版本号。
- **单向依赖防环**：`common` 基础模块绝不能反向依赖业务模块；对外暴露的 `api` 契约模块只放 DTO 和接口定义，绝不把数据库、Redis 等内部实现依赖泄漏给调用方。

除了业务依赖，**构建插件的版本同样必须锁定**，尤其是 `maven-compiler-plugin`（用 `<release>21</release>` 锁定编译字节码版本，防止和生产 JRE 不一致）、`maven-surefire-plugin`、`spring-boot-maven-plugin` 和 `flyway-maven-plugin`。

## 常见 Classpath 报错排查对照

| 报错类型 | 典型成因 | 排查动作 |
| --- | --- | --- |
| `ClassNotFoundException` | 运行期类路径确实找不到该类 | 检查是否误设了 `provided` / `test` scope，或被 `<exclusions>` 误排 |
| `NoSuchMethodError` | **最典型的版本冲突**：编译期用的是新版，运行期仲裁进了旧版 | 运行 `mvn dependency:tree -Dverbose` 定位谁拉进了旧版并在 `<dependencyManagement>` 锁定 |
| `NoClassDefFoundError` | 编译期存在，运行期加载类或静态初始化失败 | 查传递依赖缺失，或向上翻找首次触发的 `ExceptionInInitializerError` |
| `Dependency convergence error` | 启用了 `maven-enforcer-plugin` 且存在多版本分歧 | 按报错路径统一收敛版本号 |
| `UnsupportedClassVersionError` | 高版本 JDK 编译的 class 跑在了低版本 JRE 上 | 核对 `maven-compiler-plugin` 的 `<release>` 配置与运行环境 `java -version` |

遇到诡异的本地构建残留问题时，最后别忘了执行 `mvn clean package` 清空 `target` 目录重新验证。

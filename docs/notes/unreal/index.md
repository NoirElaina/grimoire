---
title: Unreal Engine 专题总览
sidebarTitle: 专题首页
---

# Unreal Engine C++ 架构图谱

不管你是刚上手虚幻引擎，还是带着 Unity、Godot 的开发习惯切过来，在 UE 里最容易卡壳的往往不是 C++ 语法，而是**引擎底层的默认假设**——为什么空 Actor 没有坐标？为什么核心组件不推荐 `GetComponent<T>()`？为什么代码里到处是 `UCLASS()`、`UPROPERTY()` 和 `.generated.h`？

这个专题不照着教程一步步点界面，而是把 Gameplay 框架、UE5 Enhanced Input、Character 组件哲学，以及支撑整座引擎的反射、CDO 与 GC 机制拆透，帮你建立一套工业级的虚幻心智模型。

## 篇目导读

| 笔记 | 核心内容与重点 |
| :--- | :--- |
| [GameMode 与角色生成](/notes/unreal/gamemode-and-default-pawn) | `AGameModeBase` 与 Unity `GameManager` 对比、Gameplay 7 大对象与多端网络存在性矩阵、`TSubclassOf<APawn>` 源码溯源、从 `PreLogin` 到 `Possess` 的角色生成全流程、三种资产加载策略 |
| [Enhanced Input 输入架构](/notes/unreal/enhanced-input-system) | 为什么严禁 `Tick()` 轮询按键、`IMC → IA → Subsystem → Component` 信号链、Modifiers 与 Triggers 预处理、C++ 完整实现与 `Build.cs` 依赖、动态上下文优先级切换与纯 C++ 空指针陷阱 |
| [Character 与组件哲学](/notes/unreal/character-and-components) | 组件继承金字塔、`RootComponent` 空间树机制、`ACharacter` 内置铁三角与客户端移动预测、$O(1)$ 指针缓存与 $O(N)$ 泛型查找的汇编级对比、构造期与运行期创建规范 |

## 推荐阅读顺序

1. **先骨架后血肉**：动手写具体功能前，先把 [GameMode 与角色生成](/notes/unreal/gamemode-and-default-pawn) 里的职责分权和服务端权威吃透。
2. **不要强行搬运 Unity 习惯**：别用空 Actor 挂一堆组件去还原 Unity 的 `GameObject` 工作流，主动顺着虚幻特化基类体系（`AActor → APawn → ACharacter`、`APlayerController`）写代码。
3. **顺着输入与实体往下打通**：看完 GameMode 再读 [Enhanced Input](/notes/unreal/enhanced-input-system) 和 [Character 与组件哲学](/notes/unreal/character-and-components)，重点理解 $O(1)$ 指针缓存和 `UPROPERTY()` 内存安全边界。

## 从 Unity 转向 Unreal 的 8 个认知重构

两种引擎在设计哲学上的差异，决定了你写出的代码是顺着引擎走，还是在跟引擎对着干：

| 架构维度 | Unity 模式（Component-Bag） | Unreal 模式（Specialized Framework） | 底层原因与工程考量 |
| :--- | :--- | :--- | :--- |
| **1. 实体观念** | **白纸空容器**：`GameObject` 几乎无特化行为，角色、敌人、灯光、相机全靠挂载组件拼装。 | **体系化特化基类**：`AActor`（可入世界）→ `APawn`（可被控制）→ `ACharacter`（双足人形物理）。 | UE 沉淀了大量 AAA 动作/射击游戏通用需求，把高频能力固化为官方基类，避免每个项目重复造轮子。 |
| **2. 空间与变换** | **强制自带 Transform**：每个 `GameObject` 都有且仅有一个 `Transform`。 | **实体自身无坐标**：`AActor` 没有位置属性，世界坐标完全由被指派为 **`RootComponent`** 的 `USceneComponent` 决定。 | 允许存在无空间位置的纯逻辑 Actor（如 `AInfo`、`AGameModeBase`），节省内存和空间树遍历开销。 |
| **3. 玩法规则管理** | **自建单例**：常见手写 `GameManager` 挂在场景中，跨场景用 `DontDestroyOnLoad`。 | **官方 Gameplay 框架**：关卡强依赖 `AGameModeBase`，规则与状态严格分权，生命周期由引擎托管。 | 防止单例膨胀成“上帝类”，并从底层奠定多人联机的服务端权威架构。 |
| **4. 组件访问** | **泛型查找驱动**：高频调用 `GetComponent<T>()`。 | **直接指针缓存（$O(1)$）为主**：内部组件靠成员变量直达；仅未知外部 Actor 用 `FindComponentByClass<T>()`。 | 规避每帧物理/动画循环里的数组遍历与 RTTI 反射校验，压榨 CPU 指令级性能。 |
| **5. 坐标系与单位** | 左手坐标系，**$Y$ 轴朝上**，前方向 $+Z$，单位 **米（m）**。 | 左手坐标系，**$Z$ 轴朝上**，前方向 $+X$，单位 **厘米（cm）**。 | 导入模型、配置重力（UE 默认 $-980\text{ cm/s}^2$）时务必注意 $1\text{ m} = 100\text{ cm}$。 |
| **6. 内存与回收** | C# 托管堆 + 自动 GC，关注装箱拆箱与闭包。 | **C++ 原生性能 + UObject 反射 GC**：基于 `UPROPERTY()` 追踪引用，分代标记-清除。 | 兼顾 C++ 零抽象开销，又通过反射体系防住内存泄漏和野指针。 |
| **7. 编译流水线** | 编译为 IL/CLR，发布时经 IL2CPP 转 C++。 | **UHT + UBT 双阶段**：UHT 先扫描宏生成 `.generated.h` 反射胶水，UBT 再调原生编译器编译。 | 理解宏预处理顺序，日常开发推荐配合 **Live Coding** 热重载。 |
| **8. 多人网络** | 通常引入第三方方案（Mirror、Photon、Netcode）。 | **原生 Client-Server 权威架构**：属性同步（Replication）、RPC、移动预测内置在核心基类中。 | 单机按标准框架写的代码，向多人联机迁移时阻力极小。 |

## 支撑虚幻运转的四大底层基石

在读具体业务类之前，先把这四块基础设施装进脑子里，后面看到各种宏和指针才不会觉得莫名其妙：

### 1. `UObject` 反射大厦与 UHT/UBT
C++ 原生不支持动态反射（Reflection）。虚幻通过代码预处理工具 **UHT（UnrealHeaderTool）** 扫描带有 `UCLASS()`、`USTRUCT()`、`UENUM()`、`UPROPERTY()`、`UFUNCTION()` 的头文件，自动生成 `.generated.h` 反射胶水代码，再交由 **UBT（UnrealBuildTool）** 驱动原生编译器编译。它同时支撑运行时类型识别（RTTI）、垃圾回收引用追踪、编辑器属性面板、网络序列化和蓝图节点绑定。

### 2. CDO（Class Default Object，类默认对象）
每个注册进 `UObject` 体系的类，在引擎启动或模块加载时都会被实例化出**唯一一个默认模板对象**，即 CDO。当场景中批量生成成千上万个 Actor 时，虚幻直接拷贝 CDO 的内存镜像，不需要反复执行复杂初始化。正因如此，**构造函数是为 CDO 服务的，严禁在构造函数里编写依赖外部运行环境或动态查找世界对象的逻辑**。

### 3. `GUObjectArray` 与反射垃圾回收（GC）
虚幻维护一张全局对象表 `GUObjectArray`。只要一个 `UObject` 指针被至少一个带有 `UPROPERTY()` 标记的有效对象持有，它就是可达的（Reachable）；一旦所有 `UPROPERTY()` 强引用断开，下一轮 GC 扫描（默认定时或切关卡时触发）就会将其销毁。原生裸指针无法被 GC 感知：需要弱引用观察对象生命周期请用 **`TWeakObjectPtr<T>`**，需要按需异步加载资源避免启动内存爆炸请用 **`TSoftObjectPtr<T>`**。

### 4. 严格的头文件生成规则

```cpp
#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Character.h"
#include "MyCharacter.generated.h" // 规则：必须是最后一个 #include

UCLASS()
class MYPROJECT_API AMyCharacter : public ACharacter
{
    GENERATED_BODY() // 规则：必须位于类体最开头，注入反射元数据
};
```

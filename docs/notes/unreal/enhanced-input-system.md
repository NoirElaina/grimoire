---
title: UE5 Enhanced Input 增强输入系统：架构原理与工程实践
sidebarTitle: Enhanced Input 输入架构
---

# UE5 Enhanced Input：数据驱动的输入信号管线

在 UE5 之前，虚幻引擎采用传统的 Axis Mappings（轴映射）和 Action Mappings（动作映射）。老系统在面对多输入源（键鼠、手柄、触屏）和复杂状态切换（步行 → 开车 → 打开背包）时非常僵硬。从 UE 5.1 开始，**Enhanced Input（增强输入系统）** 成为官方标准输入体系：它用一套纯数据驱动的管线，把**输入动作（做什么）**、**物理硬件映射（按哪个键）**和**输入数值预处理（死区、轴翻转、长按判定）**彻底解耦。

## 1. 为什么不要在 `Tick()` 里每帧轮询按键

很多初学者图省事，直接在角色 `Tick()` 里检测按键（如 `PC->IsInputKeyDown(EKeys::W)`）。这种写法进入正式项目会立刻暴露四个硬伤：

| 维度 | `Tick()` 每帧轮询（反模式） | Enhanced Input 事件驱动（工业标准） |
| :--- | :--- | :--- |
| **CPU 开销** | 无论玩家有没有操作，每帧都在空转查询硬件按键状态 | 纯事件回调，只有在产生有效物理输入时才触发 C++ 函数 |
| **多硬件抽象** | 代码写死 `EKeys::W`，手柄摇杆和触屏无法直接复用 | 代码只认抽象动作 `IA_Move`，底层键鼠/手柄全由资产配置 |
| **玩家自定义改键** | 需要自己重写整套键位映射判断逻辑 | 上下文映射原生提供动态重绑定（Rebinding）接口 |
| **状态上下文切换** | 上车、进菜单后满屏 `if-else` 判断，耦合爆炸 | 向子系统动态增删不同优先级的 `IMC`，一行代码无缝切换 |

## 2. 四级信号流水线与核心类职责

物理按键最终能调到你的 C++ 成员函数，中间依次经过四个核心类：

<NoteFlow :steps="[
  {
    title: '物理硬件输入',
    desc: '键盘 W/S/A/D、鼠标滑动、手柄摇杆或移动端触控产生原始硬件信号。'
  },
  {
    title: 'UInputMappingContext (IMC)',
    tag: '输入映射上下文',
    items: [
      '负责把物理按键绑定到抽象动作',
      'Modifiers 预处理：Swizzle 调换轴、Negate 取反、Deadzone 摇杆死区、Scalar 缩放',
      'Triggers 触发判定：Pressed、Hold 长按、Tap 连击、Chorded 组合键'
    ]
  },
  {
    title: 'UInputAction (IA)',
    tag: '输入动作资产',
    items: [
      'Digital (bool)：跳跃、开火、交互',
      'Axis1D (float)：油门深浅、扳机按压力度',
      'Axis2D (Vector2D)：平面移动 (X/Y)、视角旋转 (Yaw/Pitch)'
    ]
  },
  {
    title: 'UEnhancedInputLocalPlayerSubsystem',
    tag: '本地玩家输入子系统',
    desc: '挂在 ULocalPlayer 上，运行时动态管控激活的 IMC 列表与其 Priority（优先级）。'
  },
  {
    title: 'UEnhancedInputComponent',
    tag: '增强输入组件',
    desc: '在 SetupPlayerInputComponent 中调用 BindAction，把触发事件和标准化 FInputActionValue 派发给 C++ 回调函数。'
  }
]" />

## 3. Modifiers 与 Triggers：把脏活留在资产管线里

Enhanced Input 最舒服的设计，是让 C++ 回调函数拿到的永远是干净的标准化数值，所有轴翻转、死区滤噪和长按计时都在资产层消化掉：

### Modifiers（输入数据修饰符）
- **Swizzle Input Axis（调换轴）**：键盘 W/S 物理上只能提供 1D 数值，添加 Swizzle 并设为 `YXZ`，即可直接把它送进 2D 向量的 $Y$ 轴（前进/后退），无需在 C++ 手动拼装。
- **Negate（取反）**：乘以 `-1.0`。给 S 键（后退）和 A 键（向左）加上 Negate，数值直接变成负方向。
- **Deadzone（摇杆死区）**：解决手柄摇杆老化漂移问题——偏转小于阈值（如 `0.2`）强制归零，并在 `[0.2, 1.0]` 区间内平滑线性重映射。
- **Scalar（缩放系数）**：用于调整鼠标灵敏度或摇杆速度倍率。

### Triggers（触发判定器）
- **`ETriggerEvent::Started`**：按键按下的第一帧触发一次（起跳、拉栓）。
- **`ETriggerEvent::Triggered`**：满足触发条件期间每帧持续触发（持续走跑、持续转动视角）。
- **`ETriggerEvent::Completed`**：松开按键的瞬间触发（蓄力释放、停止跳跃）。
- **`Hold`（长按）**：必须按住指定时长（如 1.5 秒）才触发（长按拆弹、长按处决）。
- **`Chorded Action`（组合键）**：必须同时按住前置按键才生效（如 `Shift + W` 冲刺）。

## 4. C++ 完整工程实现（含模块依赖）

::: code-group
```cpp [MyCharacter.h]
#pragma once

#include "CoreMinimal.h"
#include "GameFramework/Character.h"
#include "MyCharacter.generated.h"

// 前置声明，避免包含冗余头文件拖慢编译速度
class UInputMappingContext;
class UInputAction;
struct FInputActionValue;

UCLASS()
class MYPROJECT_API AMyCharacter : public ACharacter
{
    GENERATED_BODY()

public:
    AMyCharacter();
    virtual void BeginPlay() override;

    // 重写虚幻标准输入绑定接口
    virtual void SetupPlayerInputComponent(class UInputComponent* PlayerInputComponent) override;

protected:
    // 回调函数固定接收 const FInputActionValue& 参数
    void Move(const FInputActionValue& Value);
    void Look(const FInputActionValue& Value);

    UPROPERTY(EditAnywhere, BlueprintReadOnly, Category = "Input")
    TObjectPtr<UInputMappingContext> DefaultMappingContext;

    UPROPERTY(EditAnywhere, BlueprintReadOnly, Category = "Input")
    TObjectPtr<UInputAction> MoveAction;

    UPROPERTY(EditAnywhere, BlueprintReadOnly, Category = "Input")
    TObjectPtr<UInputAction> LookAction;

    UPROPERTY(EditAnywhere, BlueprintReadOnly, Category = "Input")
    TObjectPtr<UInputAction> JumpAction;
};
```

```cpp [MyCharacter.cpp]
#include "MyCharacter.h"
#include "EnhancedInputComponent.h"
#include "EnhancedInputSubsystems.h"
#include "InputActionValue.h"

void AMyCharacter::BeginPlay()
{
    Super::BeginPlay();

    // 1. 将默认映射上下文注入本地玩家子系统（Priority 数字越大优先级越高）
    if (APlayerController* PC = Cast<APlayerController>(Controller))
    {
        if (UEnhancedInputLocalPlayerSubsystem* Subsystem =
            ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(PC->GetLocalPlayer()))
        {
            if (DefaultMappingContext)
            {
                Subsystem->AddMappingContext(DefaultMappingContext, 0);
            }
        }
    }
}

void AMyCharacter::SetupPlayerInputComponent(UInputComponent* PlayerInputComponent)
{
    Super::SetupPlayerInputComponent(PlayerInputComponent);

    // 2. 强转为 UEnhancedInputComponent 并按触发时机绑定事件
    if (UEnhancedInputComponent* EnhancedInputComp = Cast<UEnhancedInputComponent>(PlayerInputComponent))
    {
        EnhancedInputComp->BindAction(MoveAction, ETriggerEvent::Triggered, this, &AMyCharacter::Move);
        EnhancedInputComp->BindAction(LookAction, ETriggerEvent::Triggered, this, &AMyCharacter::Look);
        EnhancedInputComp->BindAction(JumpAction, ETriggerEvent::Started, this, &ACharacter::Jump);
        EnhancedInputComp->BindAction(JumpAction, ETriggerEvent::Completed, this, &ACharacter::StopJumping);
    }
}

void AMyCharacter::Move(const FInputActionValue& Value)
{
    const FVector2D MovementVector = Value.Get<FVector2D>();
    if (Controller != nullptr)
    {
        // 只提取水平偏航角 Yaw，保证“W 前进”永远指向屏幕正前方
        const FRotator Rotation = Controller->GetControlRotation();
        const FRotator YawRotation(0.0f, Rotation.Yaw, 0.0f);

        const FVector ForwardDirection = FRotationMatrix(YawRotation).GetUnitAxis(EAxis::X);
        const FVector RightDirection = FRotationMatrix(YawRotation).GetUnitAxis(EAxis::Y);

        AddMovementInput(ForwardDirection, MovementVector.Y);
        AddMovementInput(RightDirection, MovementVector.X);
    }
}

void AMyCharacter::Look(const FInputActionValue& Value)
{
    const FVector2D LookAxisVector = Value.Get<FVector2D>();
    if (Controller != nullptr)
    {
        AddControllerYawInput(LookAxisVector.X);
        AddControllerPitchInput(LookAxisVector.Y);
    }
}
```

```csharp [YourProject.Build.cs]
// 凡是使用 Enhanced Input 的模块，必须在 PublicDependencyModuleNames 中显式加入 "EnhancedInput"
PublicDependencyModuleNames.AddRange(new string[] {
    "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput"
});
```
:::

## 5. 编辑器端资产配置步骤

C++ 编译通过后，在编辑器中完成三步接线：

1. **创建 `UInputAction` 资产**（右键 → Input → Input Action）：
   - `IA_Move`：Value Type 设为 **Axis2D (Vector2D)**。
   - `IA_Look`：Value Type 设为 **Axis2D (Vector2D)**。
   - `IA_Jump`：保持默认 **Digital (bool)**。
2. **创建并配置 `IMC_Default`**（右键 → Input → Input Mapping Context）：
   - **`IA_Move`**：`W` 加 `Swizzle Input Axis Values (YXZ)`；`S` 加 `Swizzle (YXZ)` + `Negate`；`D` 无需修饰符（`+X`）；`A` 加 `Negate`（`-X`）；手柄 `Gamepad Left Thumbstick 2D-Axis` 加 `Deadzone`。
   - **`IA_Look`**：`Mouse XY 2D-Axis`（按视角习惯决定是否给 Y 轴加 `Negate`）。
   - **`IA_Jump`**：`Space Bar` 与手柄 `Gamepad Face Button Bottom`。
3. **在派生蓝图里赋值**：打开基于 `AMyCharacter` 创建的 `BP_MyCharacter`，将 `IMC_Default`、`IA_Move`、`IA_Look`、`IA_Jump` 拖入 Details 面板的 `Input` 分类槽位。

## 6. 动态上下文切换：上车、下车与菜单模式

不需要写一堆状态标志位，直接利用 `UEnhancedInputLocalPlayerSubsystem` 的优先级叠层即可：

```cpp
void AMyCharacter::EnterVehicle(UInputMappingContext* VehicleContext)
{
    if (APlayerController* PC = Cast<APlayerController>(Controller))
    {
        if (auto* Subsystem = ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(PC->GetLocalPlayer()))
        {
            // 方式 A：彻底替换（移除步行 IMC，挂载载具 IMC）
            // Subsystem->RemoveMappingContext(DefaultMappingContext);
            // Subsystem->AddMappingContext(VehicleContext, 0);

            // 方式 B（更优雅）：保留步行 IMC (Priority 0)，叠加高优先级载具 IMC (Priority 1)
            // 载具占用的按键会自动遮蔽底层步行响应，未占用的通用按键（如打开地图）仍继续生效
            Subsystem->AddMappingContext(VehicleContext, 1);
        }
    }
}
```

## 7. 实时排查技巧与高频陷阱

1. **控制台实时可视化调试**：运行游戏时按波浪号 `~` 打开控制台，输入 `showdebug enhancedinput`，屏幕右侧会实时列出当前激活的所有 `IMC`、按下的物理键、各个 `IA` 的即时输出数值与被拦截状态，是查输入无响应的第一工具。
2. **忘了注入 `LocalPlayerSubsystem`**：C++ 里写了 `BindAction` 但进游戏毫无反应，90% 是忘了在 `BeginPlay` 调用 `Subsystem->AddMappingContext()`。

::: warning 最常见新手陷阱：代码全对、编译全绿，进游戏角色却一动不动
Enhanced Input 是“**C++ 逻辑 + 编辑器资产**”双轮驱动的。如果 GameMode 里直接配的是纯 C++ 类（`DefaultPawnClass = AMyCharacter::StaticClass();`）而不是配置好资产的蓝图 `BP_MyCharacter`，那么头文件里的 `MoveAction`、`DefaultMappingContext` 全是 `nullptr`，`if (MoveAction)` 永远不成立，自然连不上任何按键。正式工程一律走蓝图派生配置；若需要纯 C++ 裸跑测试，可在 `MoveAction == nullptr` 时加一层保底输入分支。
:::

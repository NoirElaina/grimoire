---
title: GameMode 与 DefaultPawnClass：游戏规则、网络权威与角色生成全流程
sidebarTitle: GameMode 与角色生成
---

# GameMode 与 DefaultPawnClass：游戏规则、网络权威与角色生成

做一个游戏，绕不开三个最基础的架构问题：当前关卡的胜负规则谁来裁决？玩家连进来之后，怎么识别身份、分配出生点并赋予实体？联网时怎么防止客户端修改内存作弊？

从 Unity 转过来的开发者常习惯在场景里挂一个全局单例 `GameManager`；但到了复杂关卡或多人联机场景，这个单例很容易膨胀成既管胜负、又管刷怪、还存金币和弹窗的“上帝类”。虚幻引擎用一套严密的 **Gameplay 基础框架** 把职责拆开，最顶层的裁判与调度中枢就是 **`AGameModeBase`**。

## 1. 为什么虚幻要有 `GameMode`（对比 Unity `GameManager`）

| 架构维度 | Unity 常见自建 `GameManager` | Unreal 官方 `AGameModeBase` 体系 |
| :--- | :--- | :--- |
| **挂载与作用域** | 挂在场景任意 `GameObject` 上，或靠 `DontDestroyOnLoad` 跨场景保留 | 属于当前关卡世界（`UWorld`）的独立规则，在 Project Settings 或 World Settings 中直接指派 |
| **生命周期管理** | 开发者必须手动处理切场景时的状态重置与单例清理 | 引擎全权托管：切关卡时旧 GameMode 自动析构，新关卡 GameMode 随世界初始化构建 |
| **网络防作弊** | 客户端与服务端通常跑同一套脚本，必须手写大量 `if (!isServer)` 守卫关键逻辑 | **物理级服务端权威**：GameMode **仅存在于服务端**（单机时本地即服务端），客户端内存里根本没有该对象，天然杜绝客户端篡改规则 |
| **职责解耦** | 容易演变成大杂烩 | 严格分权：规则与核心类调度归 `GameMode`，全局公开状态归 `GameState`，个人公开数据归 `PlayerState` |

## 2. Gameplay 7 大骨架对象与多端存在性矩阵

虚幻把运行实体拆成职责分明的协作拓扑：

<NoteTree :nodes="[
  {
    name: 'UWorld',
    tag: '当前关卡世界',
    children: [
      { name: 'AGameModeBase', tag: '仅服务端', note: '规则裁判、核心类调度与角色生成' },
      { name: 'AGameStateBase', tag: '全端同步', note: '全局公开状态，如比赛剩余时间、队伍总比分' },
      {
        name: '玩家矩阵',
        note: '每个连入玩家各自持有一组对应对象',
        children: [
          {
            name: 'APlayerController',
            tag: '玩家大脑',
            note: '硬件输入映射、视角管理、UI 交互、向服务端发 RPC',
            children: [
              { name: 'APawn / ACharacter', tag: 'Possess 附身控制', note: '玩家在世界中的肉身：碰撞、移动、骨骼动画' }
            ]
          },
          { name: 'APlayerState', tag: '全端同步', note: '个人公开数据，如昵称、击杀数、Ping、等级' },
          { name: 'AHUD', tag: '仅本地客户端', note: '2D 绘制管理器，现代常配合 UMG 使用' }
        ]
      }
    ]
  }
]" />

在**专用服务器（Dedicated Server）**、**主控客户端（Listen Server）**与**普通客户端（Client）**上，看清每个类在哪一端存在、是否自动复制，是写联机代码不踩空指针的前提：

| 类名 | 服务端存在？ | 客户端存在？ | 是否自动网络同步？ | 核心职责 |
| :--- | :---: | :---: | :---: | :--- |
| **`AGameModeBase`** | 是 | **否（永远为 `nullptr`）** | 从不同步 | 关卡规则裁决、出生点决策、角色生成 |
| **`AGameStateBase`** | 是 | 是 | 是（服务端广播全员） | 对局阶段、剩余时间、存活人数等全局公开状态 |
| **`APlayerController`** | 是 | **仅本人存在** | 私有通信（针对拥有者） | 接收输入、管理摄像机、向服务端发起操作请求 |
| **`APlayerState`** | 是 | 是（全员互相可见） | 是（服务端广播全员） | 排行榜所需的玩家公开数据（击杀、得分、Ping） |
| **`APawn` / `ACharacter`** | 是 | 是 | 是（位置与状态物理同步） | 角色在虚拟世界中的物理实体与交互 |
| **`AHUD`** | **否** | 仅本地存在 | 从不同步 | 本地客户端 UI 渲染管理 |

## 3. `DefaultPawnClass` 源码溯源：为什么用 `TSubclassOf<APawn>`

在自定义 GameMode 的构造函数里，最经典的一行配置是：

```cpp
AMyGameMode::AMyGameMode()
{
    DefaultPawnClass = AMyCharacter::StaticClass();
}
```

`DefaultPawnClass` 并不是你在子类里新定义的，而是顺着继承链来自 `AGameModeBase`：

<NoteTree :nodes="[
  {
    name: 'UObject',
    children: [
      {
        name: 'AActor',
        children: [
          {
            name: 'AInfo',
            note: '纯逻辑 Actor，无空间位置，RootComponent 为空',
            children: [
              {
                name: 'AGameModeBase',
                tag: '声明 DefaultPawnClass',
                note: '位于 GameModeBase.h',
                children: [
                  {
                    name: 'AGameMode',
                    note: '扩展了 WaitingToStart / InProgress 等标准比赛状态机',
                    children: [
                      { name: 'AMyGameMode', tag: '业务子类' }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  }
]" />

底层源码声明如下（`GameModeBase.h`）：

```cpp
UPROPERTY(EditAnywhere, BlueprintReadWrite, Category=Classes)
TSubclassOf<APawn> DefaultPawnClass;
```

**为什么是 `TSubclassOf<APawn>` 而不是原生裸指针 `UClass*`？**

1. **编译期类型安全约束**：如果用 `UClass*`，哪怕你误传了一个 `UStaticMesh::StaticClass()` 进去，编译器也不会拦截，直到进游戏生成角色时崩溃；而 `TSubclassOf<APawn>` 是强类型模板，在编译期就强制要求传入的类必须派生自 `APawn`。
2. **编辑器下拉菜单动态过滤**：在蓝图编辑器面板里配置该属性时，下拉框会自动只展示 `APawn` 及其子类（如 `ACharacter`、`AWheeledVehiclePawn`），防止策划选错。

除了 `DefaultPawnClass`，`AGameModeBase` 还集中管控着整套初始骨架类：

| 属性槽位 | 默认基类 | 核心职能 |
| :--- | :--- | :--- |
| `DefaultPawnClass` | `APawn` / `ACharacter` | 玩家操控的物理实体（肉身） |
| `PlayerControllerClass` | `APlayerController` | 处理硬件输入与视角调度的大脑 |
| `PlayerStateClass` | `APlayerState` | 随玩家生命周期存在的多端同步公开账本 |
| `GameStateClass` | `AGameStateBase` | 记录全局胜负与流程进度的公开公告板 |
| `HUDClass` | `AHUD` | 本地 2D/UI 界面渲染管理器 |
| `SpectatorClass` | `ASpectatorPawn` | 玩家死亡后或裁判视角使用的自由漫游摄像机 Pawn |

## 4. 角色诞生流水线：从连入到 `Possess`

当玩家进入关卡时，虚幻引擎把 `DefaultPawnClass` 变成可操作角色的完整调用时序都在 `AGameModeBase` 里：

<NoteFlow :steps="[
  { title: 'AGameModeBase::PreLogin', tag: '准入校验', desc: '玩家发起连入请求时触发，校验黑名单、版本号与房间密码，决定是否放行。' },
  { title: 'AGameModeBase::Login', tag: '生成大脑', desc: '按 PlayerControllerClass 生成该玩家的 APlayerController 实例，并同步创建对应 APlayerState。' },
  { title: 'AGameModeBase::PostLogin', tag: '正式登入', desc: '玩家完成安全连接与基础属性复制，准备投入游戏世界。' },
  {
    title: 'AGameModeBase::RestartPlayer(AController* NewPlayer)',
    tag: '选点 · 生成 · 附身',
    items: [
      'ChoosePlayerStart(NewPlayer)：遍历场景 APlayerStart 挑选最佳出生点 Transform',
      'SpawnDefaultPawnAtTransform(...)：读取 DefaultPawnClass，调 UWorld::SpawnActor 实例化角色',
      'FinishRestartPlayer(NewPlayer, Rotation)：校准初始朝向与基础状态',
      'NewPlayer->Possess(NewPawn)：控制权交接，触发 Pawn::PossessedBy 与 Controller::OnPossess'
    ]
  }
]" />

定制复杂开局行为时，直接重写 `AGameModeBase` 预留的虚函数即可：

- **动态分配出生点**：重写 `ChoosePlayerStart_Implementation(AController* Player)`，实现红蓝阵营分区出生或避开敌人视线出生。
- **按职业动态生成不同角色**：重写 `GetDefaultPawnClassForController_Implementation(AController* InController)`，按玩家选人结果动态返回战士、法师或射手的 Pawn 类，不必写死单一 `DefaultPawnClass`。
- **延迟生成角色**：重写 `RestartPlayer`，等玩家加载完资源或点击“准备”按钮后再实例化实体。

## 5. 为 `DefaultPawnClass` 指定蓝图资产的三种策略

::: code-group
```cpp [方式一：构造期硬引用（仅适合原型）]
AMyGameMode::AMyGameMode()
{
    // 蓝图生成的字节码类路径末尾必须带 _C 后缀
    static ConstructorHelpers::FClassFinder<APawn> PlayerPawnBPClass(
        TEXT("/Game/Blueprints/BP_PlayerCharacter.BP_PlayerCharacter_C")
    );
    if (PlayerPawnBPClass.Class != nullptr)
    {
        DefaultPawnClass = PlayerPawnBPClass.Class;
    }
}
// 缺点：美术一旦挪动资产路径就会加载失败，且资产会随 GameMode 启动常驻内存。
```

```text [方式二：C++ 基类 + 蓝图配置派生（官方推荐标准）]
1. C++ 的 AMyGameMode 只写游戏规则与逻辑框架，不硬编码任何美术或蓝图路径。
2. 编辑器右键基于 AMyGameMode 创建派生蓝图 BP_MyGameMode。
3. 在 BP_MyGameMode 的 Classes 面板中，通过下拉框可视化指定 BP_PlayerCharacter。
```

```text [方式三：软引用异步按需加载（大型多角色项目）]
声明 TSoftClassPtr<APawn>，游戏启动时不把所有角色模型一次性加载进内存；
等选人结束后，通过 UAssetManager::GetStreamableManager().RequestAsyncLoad()
异步加载目标角色类再生成，防止启动时内存爆炸。
```
:::

## 6. GameMode 三级覆盖优先级

引擎判定当前关卡最终生效哪个 GameMode，遵循严格的三级降级规则：

1. **URL 命令行启动参数（最高）**：例如 `OpenLevel?game=/Script/Project.SpecialGameMode`。
2. **关卡编辑器 World Settings（次高）**：当前关卡世界设置里的 `GameMode Override`。
3. **Project Settings（默认保底）**：`Project Settings → Maps & Modes → Default GameMode`。

## 7. 生产级避坑要点

::: danger 避坑 1：在客户端调用 `GetWorld()->GetAuthGameMode()` 引发空指针崩溃
单机测试一切正常，一开 Dedicated Server 多人测试客户端立刻 Crash——因为 `AGameModeBase` 仅存在于服务端，客户端调用 `GetAuthGameMode()` 永远返回 `nullptr`。客户端需要读取比赛剩余时间、比分等全局状态时，必须改查 `GetWorld()->GetGameState<AMyGameState>()`。
:::

::: warning 避坑 2：在构造函数里写动态世界操作污染 CDO
在 GameMode 构造函数里调用 `SpawnActor` 或读取运行时外部对象，会导致打开编辑器就报错甚至卡死——因为引擎启动构建 CDO 时就会触发一次构造函数，此时游戏世界根本还没运行。构造函数只做默认属性赋值，动态逻辑一律放进 `BeginPlay()` 或 `PostLogin()`。
:::

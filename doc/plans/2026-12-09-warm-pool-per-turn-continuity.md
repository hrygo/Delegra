# WarmPool 下的 per-turn 连续对话方案

## 目标

在 Kubernetes `SandboxWarmPool` 提供的预热 Pod 上运行 Delegra 的
`paperclip_runner`，每轮结束销毁已领取的 Pod，同时允许下一轮在新 Pod 中恢复
此前的 Runner 和 Codex 会话状态以及工作区。

> **私有员工专家任务例外**：该方案描述普通 per-turn 任务的 WarmPool 启动加速路径，
> 不适用于当前的私有员工专家任务。私有专家任务必须关闭 `warmPool.enabled`，并使用
> `runnerLifecycleMode=per_turn` 与 `reuseLease=false`，以保证每个任务的隔离绑定不会
> 与 WarmPool 的预热领取语义混淆。

本方案使用 Delegra 已有的 per-turn 持久化机制。WarmPool 只缩短新沙箱的启动
时间，不承担会话或工作区持久化职责。

## 术语边界

- **WarmPool** 是 Kubernetes 插件的启动加速路径。每次 `SandboxClaim` 领取一个
  Pod；领取结果中的 `poolHit` 表示 Pod 是否来自预热池。Pod 属于当前租约，任务
  结束时删除 Claim、Sandbox 和 Pod，不把已执行过任务的 Pod 放回池中。
- **`lifecycleMode=per_turn`** 表示 Runner 和沙箱都按轮结束。没有可复用租约时，
  沙箱生命周期为 `destroy_after_turn`。
- **`lifecycleMode=warm`** 表示保留运行中的 Runner/沙箱供后续轮次复用。它不是
  本方案的连续性机制，不能用来描述 Kubernetes WarmPool 的 Pod 预热。

## 每轮状态流

```text
第 N 轮结束
  Runner 写入 suspended 状态
  Delegra 验证 Runner 与 Provider 会话身份
  ├─ 备份 Runner + Codex 持久化目录
  └─ 备份工作区
  持久化成功后销毁本轮 SandboxClaim / Sandbox / Pod

第 N+1 轮开始
  新建 SandboxClaim
  ├─ poolHit=true：领取已预热的空 Pod
  └─ poolHit=false：冷启动 Pod
  恢复工作区
  恢复 Runner + Codex 状态，并校验 Provider 会话身份
  校验通过后继续原 Provider 会话
```

工作区同步与 harness 备份是两条独立状态链。仅恢复 Codex 会话目录不能恢复
工作区文件；`poolHit=true` 也不能证明 Provider 会话已经恢复。

## 实现契约

1. WarmPool 领取结果映射为本轮新建的 Provider lease，获取结果为 `created`。
2. per-turn 策略将租约作为 `ephemeral`，目标的 `reusableLeaseConfigured` 和
   有效 `reusableLeases` 能力均为 `false`。`poolHit` 只用于记录来源/启动耗时，
   不改变租约是否可复用。
3. Runner 结束时，先确认精确挂起状态，再导出 Runner 与 harness 持久化目录，
   校验身份并写入加密的 native harness backup。工作区由 native workspace sync
   持久化。
4. 下一轮在新建租约中，只有备份可用且可验证时才恢复。恢复后必须确认 Provider
   会话身份与清单一致，才可继续旧会话。
5. checkpoint 未保存时，不得假装恢复成功。系统必须使旧 Provider 状态不可恢复，
   后续启动新 Provider 会话或按现有错误策略停止。
6. 一轮结束的 release/destroy 必须取得资源已停止/销毁的确认，再解除资源隔离；
   WarmPool 领取的 Pod 不回池。

## Kubernetes 版本依赖

会话与工作区备份、加密存储、文件传输及恢复均由 Delegra 实现，不依赖
Kubernetes Pod 快照、暂停/恢复或更高版本的 Kubernetes API。WarmPool 的
`SandboxClaim` 和 `SandboxWarmPool` CRD/Controller 是独立前提；其是否可用取决于
目标集群已安装的 agent-sandbox 版本和 CRD，而非本方案的状态恢复逻辑。

## 故障边界

- `poolHit=true` 但 checkpoint 不存在：本轮仍可执行；不能声称恢复原 Provider
  会话。
- checkpoint 上传、校验或恢复失败：不得把新会话误认成旧会话；按 native
  Runner 已有的失败关闭/新会话降级策略处理。
- 工作区恢复失败：即使 harness 备份有效也不得静默继续，以免会话看到不一致的
  文件状态。
- 同一个 sandbox lease 被意外标成 reusable：这违反 WarmPool 的单向租约契约；
  应由生命周期决策与回归检查发现，而不能靠 `poolHit` 修补。

## 验收方式

- WarmPool 插件测试确认 `poolHit` 会进入租约元数据，release 会删除 Claim、
  Sandbox 和 Pod。
- Runtime-selection 测试确认 `per_turn` 的 WarmPool hit 仍选择
  `destroy_after_turn`。
- Native Runner 测试确认新建、不可复用的沙箱在备份可用时进入已验证恢复分支，
  并在备份缺失或身份不匹配时拒绝恢复。
- 端到端验收需观察一条连续对话的两轮 run：第一轮完成 checkpoint 并销毁 Pod；
  第二轮记录 claim 的 `poolHit`，随后出现 harness restore 与身份校验成功，工作区
  文件连续，回复基于原会话上下文。

## 当前实现判断

Native Runner 已有 per-turn harness checkpoint、加密持久化、创建新 sandbox 后
恢复及身份校验；Kubernetes 插件已有 WarmPool claim 与单向销毁。补充的实现工作
应锁定这两个已有契约的组合，避免引入第二套 WarmPool 专用状态格式或依赖
Kubernetes 快照能力。

## 源码核对记录

- Kubernetes driver manifest 不声明 `sandboxCapabilities.reusableLeases`。
- Environment runtime 只有在 provider 声明并验证 reusable 生命周期 RPC，且配置
  `reuseLease=true` 时才创建 `reuse_by_environment` lease；否则 lease 为 ephemeral。
- Native runtime selection 在没有可复用租约时将 `per_turn` 映射为
  `destroy_after_turn`。
- 新建、不可复用 sandbox 且备份可用时，Native Runner 进入 verified restore 分支；
  `poolHit` 来源标记不参与恢复准入判断。
- 因此本次实现是文档和回归测试，锁定已有模块的组合契约；无需新增 WarmPool
  专用的 session 存储或 Kubernetes 快照机制。

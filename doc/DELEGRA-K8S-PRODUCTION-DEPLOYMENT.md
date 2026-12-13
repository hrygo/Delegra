# Delegra Kubernetes 生产部署方案

> **状态**：候选发布（待完成第 7 节 Go/No-Go 阻塞门禁核验）  
> **负责人**：`hrygo`（Delegra Platform）  
> **适用基线**：`hrygo/Delegra:deploy`（上游稳定基线 `v2026.1117.0` + Kubernetes 智能调度主链路 PR `#77`–`#85`）  
> **目标发布版本**：`<RELEASE_VERSION>`（构建与清单示例统一使用变量占位，禁止直接沿用硬编码版本号）  
> **最后更新**：2026-11-30  
> **清单位置**：[`deploy/k8s/`](../deploy/k8s/)（Kustomize Base + `staging` / `prod` Overlays）  
> **关联验收**：[`packages/plugins/sandbox-providers/kubernetes/E2E-CLUSTER-ACCEPTANCE.md`](../packages/plugins/sandbox-providers/kubernetes/E2E-CLUSTER-ACCEPTANCE.md) · [`scripts/verify-k8s-scheduling-e2e.sh`](../scripts/verify-k8s-scheduling-e2e.sh)  
> **关联 PR**：[#111](https://github.com/hrygo/Delegra/pull/111) · [#112](https://github.com/hrygo/Delegra/pull/112)

> **命名约定说明**：Delegra 基于上游 Paperclip 维护，控制面服务、命名空间、环境变量与配额沿用 `paperclip-*` / `PAPERCLIP_*` 命名；Delegra 自研扩展（零信任 AI 网关代理、ARM64 专家镜像、部署清单）使用 `delegra-*` / `DELEGRA_*` 命名。文中术语遵循 RFC 2119 规范：**必须**（强制要求）、**禁止**（硬性红线）、**应当**（强烈建议）。

## 1. 目标与非目标（Goals & Non-Goals）

- **目标（Goals）**：
  - 定义单集群 AWS EKS ARM64（Graviton 3/4 + 裸金属 `kata-fc`）生产环境的完整 Kubernetes 编排方案，覆盖控制面（`paperclip-server`）、零信任 AI 网关代理（`delegra-gateway-proxy`）、多租户单向沙箱平面、数据库升级前迁移与对称回滚契约。
  - 通过 Kustomize Base + `staging`/`prod` Overlays 复用 [`packages/plugins/sandbox-providers/kubernetes/manifests/`](../packages/plugins/sandbox-providers/kubernetes/manifests) 中的 5 份静态清单，保持单一事实来源。
- **非目标（Non-Goals）**：
  - 不涵盖底层 AWS VPC、IAM Role、EKS 集群、托管 PostgreSQL 与 S3 存储桶的 Terraform/IaC 建置。
  - 不涵盖控制面多活高可用（当前控制面受进程内调度状态约束为单副本）及跨地域灾备切换。

## 2. 架构与流量拓扑

| 组件 | 命名空间与端口 | 核心职责与弹性规格 |
| :--- | :--- | :--- |
| **控制面（`paperclip-server`）** | `paperclip` / TCP `3100` | 启动时通过 `PAPERCLIP_EXECUTION_MODE=kubernetes` 与 `PAPERCLIP_K8S_IN_CLUSTER=true` 强制锁定 K8s 沙箱模式（[`server/src/services/execution-policy-bootstrap.ts`](../server/src/services/execution-policy-bootstrap.ts)）；以 Server-Side Apply（SSA）懒加载协调各公司租户命名空间 `paperclip-{companySlug}`。受进程内队列/令牌状态约束，当前**必须**保持 `replicas: 1` 与 `strategy.type: Recreate`。 |
| **零信任 AI 网关代理（`delegra-gateway-proxy`）** | `paperclip` / TCP `8443` | 集群级 AI 出口代理（HPA `3–20` 副本、PDB `minAvailable: 2`）。沙箱 Pod 绝不持有用户模型 API Key，仅持有通过 `exec` stdin 原子写入 tmpfs（`/run/delegra-auth/lease-token`，`0600`）的**单次租约级瞬态会话 Token（ephemeral per-lease token）**；每次模型请求经代理回调控制面 `/internal/runner/v1/gateway-authorize` 逐请求鉴权。 |
| **弹性计算平面（`SandboxClaim` / `SandboxWarmPool`）** | 租户命名空间 `paperclip-{companySlug}` | 基于 `kubernetes-sigs/agent-sandbox` `v1beta1` 的声明式预热认领与严格单向销毁（`DeleteForeground`，绝不回池），配合 KEDA（Kubernetes Event-driven Autoscaling）潮汐伸缩与 Karpenter v1 双 ARM64 节点池（普通 Graviton 3/4 池 `expert-sandbox-arm64` 与裸金属 Firecracker 微虚拟机池 `expert-sandbox-kata-fc-arm64`）。 |

### 单副本控制面停机窗口与 `/paperclip` RWO PVC 边界

- **停机窗口说明**：由于所有模型请求均需回调 `paperclip-server:3100` 鉴权，且控制面使用 `replicas: 1` + `Recreate` + RWO PVC（ReadWriteOnce PersistentVolumeClaim），每次控制面升级、回滚或节点驱逐期间（通常 30s–120s，取决于 EBS 卸载/重挂耗时）全集群 AI 鉴权将进入 fail-closed 中断窗口，且进程内状态（`PriorityBackpressureQueue`、`pendingLeaseTokensByLease`、`readySandboxesByLease`）会清空并由新控制面重建。
- **`/paperclip` 卷职责**：在生产环境外置 PostgreSQL 与 S3 后，`/paperclip` PVC 仅承载实例配置文件（`config.json`）与控制面本地运行时缓存，不存放业务数据库或对象附件；若未来将 `config.json` 完全配置化为只读 ConfigMap，应将该 RWO PVC 替换为 `emptyDir` 以消除跨可用区调度锁定。

## 3. 前置条件与依赖矩阵（Prerequisites）

| 依赖项 | 最低版本 / 规格要求 | 预检命令 | 不满足时的影响 |
| :--- | :--- | :--- | :--- |
| **Kubernetes 集群** | `>= 1.30`（需 GA 的 `ValidatingAdmissionPolicy`、SSA、PSS `restricted`） | `kubectl version` | 无法应用 RBAC 边界策略或租户命名空间 PSS 校验失败 |
| **agent-sandbox 控制器** | `>= v1.0.12`（含 `v1beta1` CRD，建议 `--sandbox-warm-pool-max-batch-size=4`） | `kubectl get crd sandboxclaims.extensions.agents.x-k8s.io` | 暖池认领与 `SandboxTemplate` 不可用 |
| **Cilium CNI** | `>= 1.15`（启用 DNS Proxy + **节点间 WireGuard/IPsec 透明加密**） | `kubectl get crd ciliumnetworkpolicies.cilium.io` | 无法精确放行 FQDN，且无法满足 C3/C4 集群内传输加密要求 |
| **Kata Containers（`kata-fc`）** | 已安装 `kata-fc` RuntimeClass（仅 C3/C4 受监管数据必需） | `kubectl get runtimeclass kata-fc` | C3/C4 受监管任务按 fail-closed 原则拒绝启动 |
| **KEDA / Karpenter / ESO** | KEDA `>= 2.14`、Karpenter `v1`、External Secrets Operator `>= 0.9` | `kubectl get crd scaledobjects.keda.sh nodepools.karpenter.sh externalsecrets.external-secrets.io` | 潮汐暖池、ARM64 双节点池与密钥自动同步不可用 |
| **ingress-nginx + cert-manager** | `ingress-nginx`（命名空间 `ingress-nginx`）+ `cert-manager` `ClusterIssuer` | `kubectl get ingressclass nginx` | 外部 HTTPS/WSS 入口与 `/internal/` 拦截规则不可用 |
| **外部 PostgreSQL & S3** | 托管 PostgreSQL `16/17` + S3 兼容对象存储（参见 [`docs/deploy/database.md`](../docs/deploy/database.md) 与 [`docs/deploy/storage.md`](../docs/deploy/storage.md)） | 数据库连通性与 S3 读写探针 | 禁止在生产使用嵌入式数据库或本地磁盘存储 |
| **Kata-FC 裸金属节点前置** | AWS Graviton 裸金属（`c7g/m7g.metal`）、`PAGESIZE == 4096`、`/dev/kvm`、Kernel `>= 6.1`、200Gi 独立 EBS `devmapper` thin-pool（`base_image_size = "10GB"`） | 节点 `userData` 启动期强断言 | 节点初始化直接退出；200Gi 池配 10GB 基准盘单节点并发上限约 18–20 沙箱，**必须**配置 thin-pool 使用率告警（`> 80%`）防整机 I/O 挂死 |

## 4. 打包策略与镜像构建契约

### 4.1 Kustomize 聚合与跨目录安全边界

- [`deploy/k8s/base/kustomization.yaml`](../deploy/k8s/base/kustomization.yaml) 聚合控制面/基础设施清单及 [`packages/plugins/sandbox-providers/kubernetes/manifests/`](../packages/plugins/sandbox-providers/kubernetes/manifests) 下的 5 份静态清单（`priority-classes.yaml`、`delegra-gateway-proxy.yaml`、`arm64-image-prepuller-daemonset.yaml`、`warm-pool-v1beta1.yaml`、`karpenter-dual-nodepool-overprovisioning.yaml`）。
- [`deploy/k8s/base/configurations/sandbox-template-images.yaml`](../deploy/k8s/base/configurations/sandbox-template-images.yaml) 注册了 `extensions.agents.x-k8s.io/SandboxTemplate` 的镜像字段映射，使 overlay 的 `images:` 自动改写 `SandboxTemplate` 镜像摘要。
- **跨目录加载边界**：渲染时**必须**传入 `--load-restrictor=LoadRestrictionsNone`。在多租户 Argo CD 集群中，**禁止**在全局 `argocd-cm` 无限制放开该选项，**应当**通过独立的 Config Management Plugin（CMP）或限定仓库范围隔离该构建参数。

### 4.2 三类生产镜像构建与不可变摘要契约

1. **控制面镜像（`delegra-server`）**：根目录 [`Dockerfile`](../Dockerfile) 默认 `--target production` 不包含已编译 Kubernetes 沙箱插件，且缺 `PAPERCLIP_BUILD_COMMIT` 时会跳过远程 `provider-pack`（OpenCode/ACPX 远程运行包）。生产**必须**使用 `--target cloud` 构建、推送并提取 `@sha256` 摘要：

```bash
export RELEASE_VERSION="<RELEASE_VERSION>"

docker buildx build \
  --platform linux/arm64 \
  --target cloud \
  --build-arg CLOUD_BUNDLED_PLUGINS="kubernetes" \
  --build-arg PAPERCLIP_BUILD_COMMIT="$(git rev-parse HEAD)" \
  --build-arg PAPERCLIP_BUILD_VERSION="${RELEASE_VERSION}" \
  --push \
  -t "ghcr.io/hrygo/delegra-server:${RELEASE_VERSION}" .

docker buildx imagetools inspect "ghcr.io/hrygo/delegra-server:${RELEASE_VERSION}" --format '{{json .Manifest.Digest}}'
```

2. **零信任网关代理镜像（`delegra-gateway-proxy`）**：基于 [`packages/plugins/sandbox-providers/kubernetes/Dockerfile.gateway-proxy`](../packages/plugins/sandbox-providers/kubernetes/Dockerfile.gateway-proxy) 构建推送并记录 `@sha256` 摘要。
3. **ARM64 专家运行时镜像（`codex-min` / `codex-node` / `codex-java-21` 等）**：从 [`docker/expert-runtime/README.md`](../docker/expert-runtime/README.md) 发布的签名回执 `expert-images-release.json` 中提取已验签的 `@sha256` 摘要，填入 [`deploy/k8s/overlays/prod/kustomization.yaml`](../deploy/k8s/overlays/prod/kustomization.yaml) 的 `images:` 段。


## 5. 配置、占位符与密钥清单

### 5.1 Overlay 必填占位符清单

上线前**必须**在 [`deploy/k8s/overlays/prod/kustomization.yaml`](../deploy/k8s/overlays/prod/kustomization.yaml) 中替换以下全部占位符（`staging` 同理）：

| 占位符 | 作用对象 | 说明 |
| :--- | :--- | :--- |
| `<DELEGRA_PROD_DOMAIN>` | `paperclip-server-config`、`Ingress/paperclip-server` | 控制面外部规范域名（HTTPS 与 WSS 共用） |
| `<PROD_AWS_ACCOUNT_ID>` | `ServiceAccount/paperclip-server` | IRSA Role 所属 AWS 账号 ID |
| `<PINNED_SERVER_DIGEST>` / `<PINNED_PROXY_DIGEST>` / `<PINNED_CODEX_*_DIGEST>` | `images:` 段 | 经构建回执验签的 64 位十六进制 SHA-256 摘要（生产**禁止**浮动标签） |

### 5.2 生产强制配置覆盖表

控制面基础环境变量（强制 Kubernetes 执行模式、关闭自动迁移、`cilium` 出口模式及代理地址）已固化在 [`deploy/k8s/base/kustomization.yaml`](../deploy/k8s/base/kustomization.yaml) 的 `configMapGenerator` 中；以下 4 项**必须**在对应位置显式核对与覆写：

| 配置项 | 默认值 / 现状 | 生产必须值 | 配置注入位置 |
| :--- | :--- | :--- | :--- |
| `DATABASE_PREPARED_STATEMENTS` | 未设 | 经事务级连接池时设为 `false` | `overlays/prod/kustomization.yaml`（`configMapGenerator` merge） |
| `expertZeroTrust.gatewayProxyPort` | `8443`（已与 [`types.ts`](../packages/plugins/sandbox-providers/kubernetes/src/types.ts) 默认值对齐） | `8443` | 控制面 Kubernetes 执行环境配置（Instance/Company Environment JSON） |
| `expertZeroTrust.gatewayProxyUrl` | 无 | `http://delegra-gateway-proxy.paperclip.svc:8443`（仅代理端启用 L7 TLS 时改 `https://`） | 控制面 Kubernetes 执行环境配置 |
| `capacityAdmission.quotaName` | `paperclip-quota`（已与 [`capacity-admission.ts`](../packages/plugins/sandbox-providers/kubernetes/src/capacity-admission.ts) 默认值对齐） | `paperclip-quota` | 控制面 Kubernetes 执行环境配置 |

控制面零信任专家网关发放与任务限流环境变量：设置任一 `DELEGRA_GATEWAY_UPSTREAM_*` 后，每个专家任务在插入 `heartbeat_runs` 前即绑定一次性 `proxySessionToken`，由 K8s provider 通过 Secret + tmpfs 投递到 `/run/delegra-auth/lease-token`；未配置时本地/开发运行时保持原有凭据路径。

私有员工专家任务当前强制使用非 WarmPool 的 per-task 隔离配置：`runnerLifecycleMode=per_turn`、`reuseLease=false`、`warmPool.enabled=false` 且启用 `expertZeroTrust`。Kubernetes `SandboxWarmPool` 仍可用于普通 per-turn 任务的启动加速，但不能用于私有员工专家任务；这样可避免将预热 Pod 的领取语义误认为跨任务上下文可复用。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DELEGRA_GATEWAY_UPSTREAM_AUTHORIZATION` | 未设 | 网关代理转发 `/v1/responses` 的上游 `Authorization` 头；设置后启用专家网关 lease 发放。 |
| `DELEGRA_GATEWAY_UPSTREAM_HEADERS` | 未设 | JSON 对象形式的附加上游头，与上一条合并（同名头后者覆盖）。 |
| `DELEGRA_GATEWAY_EXPERT_ALLOWED_MODELS` | 未设（回退专家 agent 的 `adapterConfig.model`，再回退 `*`） | 逗号分隔的上游模型白名单；`authorize` 对白名单外模型返回 `403 MODEL_NOT_ALLOWED`。 |
| `DELEGRA_EXPERT_TASK_RATE_LIMIT_PER_MINUTE` | `30` | 每个员工主体（org + issuer + subject）每分钟新建任务上限；`0` 关闭。超限返回 `429 EXPERT_RATE_LIMITED`。 |

当前上游凭据按控制面全局配置；若需按员工身份解析（例如 AI 连接 / RFC 8693 令牌），后续应将 `resolveUpstreamHeaders` 替换为按 `userId` 查询的解密凭据解析器。

### 5.3 ExternalSecret 密钥契约（[`deploy/k8s/overlays/prod/external-secrets.yaml`](../deploy/k8s/overlays/prod/external-secrets.yaml)）

| Target Secret | 消费组件 | 外部密钥路径与轮换说明 |
| :--- | :--- | :--- |
| `paperclip-server-secrets` | `paperclip-server`、`paperclip-db-migrate` | 对应 `delegra/prod/paperclip-server`（数据库、认证、主加密密钥）及 `delegra/prod/gateway-internal`（内部鉴权令牌）；轮换内部令牌时需同步更新代理并滚动重启双方 |
| `delegra-gateway-proxy-auth` | `delegra-gateway-proxy` | 对应 `delegra/prod/gateway-internal`（内部鉴权令牌与上游模型网关地址） |

## 6. 安全与 RBAC 边界

- **控制面 `ClusterRole` 爆炸半径与护栏**：[`deploy/k8s/base/paperclip-server-rbac.yaml`](../deploy/k8s/base/paperclip-server-rbac.yaml) 的 `ClusterRole` **禁止**授予全局 `secrets` 的 `get`/`list`/`watch` 权限（仅保留按 run 的 `create`/`delete`），彻底杜绝跨命名空间读取系统凭据；同时**必须**同步部署 [`deploy/k8s/base/paperclip-server-rbac-guard.yaml`](../deploy/k8s/base/paperclip-server-rbac-guard.yaml)（`ValidatingAdmissionPolicy`，作用于 `CREATE`/`UPDATE`/`DELETE`/`CONNECT`），硬性拒绝 `paperclip-server` ServiceAccount 在系统命名空间执行 `pods/exec`、`secrets` 写入与 RBAC 变更。
- **东西向加密边界（C3/C4 受监管数据强约束）**：C3/C4 指企业内部受监管/高敏感数据分级（强制调度至 `kata-fc` 裸金属微虚拟机池）。集群内控制面（`:3100`）与 `delegra-gateway-proxy`（`:8443`）默认走应用层 `http://`；生产环境**必须**满足以下二者之一，绝不允许跨节点明文传输：
  1. **L3/L4 透明加密**：在 Cilium 启用 WireGuard 或 IPsec 节点间透明加密（应用层仍保持 `http://`，无需改为 `https://`）；
  2. **L7 应用层 mTLS**：通过 `cert-manager` 私有 CA 为控制面与代理签发短生命周期证书，并将 `gatewayProxyUrl` 与 `PAPERCLIP_SERVER_URL` 切换为 `https://`。
- **南北向与网络隔离边界**：[`deploy/k8s/base/paperclip-server-ingress.yaml`](../deploy/k8s/base/paperclip-server-ingress.yaml) 在 Ingress 层显式拦截外部访问 `/internal/*`（返回 `403`）；[`deploy/k8s/base/delegra-gateway-proxy-control-plane-netpol.yaml`](../deploy/k8s/base/delegra-gateway-proxy-control-plane-netpol.yaml) 仅允许 `app: paperclip-server` 访问代理 `8443` 端口；两个 `EC2NodeClass` 均启用 IMDSv2 且 `httpPutResponseHopLimit: 1`。

## 7. 发布准入与已知阻塞门禁（Go/No-Go Checklist）

以下 3 项为**上线前强制阻塞门禁**，未闭环前**禁止**放行生产流量：

- [x] **门禁 G-1（多副本代理撤销广播代码阻塞 — 已闭环）**：[`server/src/services/native-runtime/expert-gateway-revocation-bridge.ts`](../server/src/services/native-runtime/expert-gateway-revocation-bridge.ts) 已补齐对 HTTP 代理地址的逐次 DNS A/AAAA 全副本解析与并发扇出能力（支持 IPv4/IPv6、自动去重、保留原 `Host` 头、HTTPS 与字面量 IP 透传、DNS 异常优雅回退，并支持通过 `DELEGRA_GATEWAY_PROXY_DNS_FANOUT=false` 关闭），[`deploy/k8s/base/kustomization.yaml`](../deploy/k8s/base/kustomization.yaml) 已默认指向 `delegra-gateway-proxy-headless.paperclip.svc:8443`，可在 HPA 多副本（3–20）下实现全副本 `<100ms` 撤销广播。
- [ ] **门禁 G-2（跨命名空间 `warmPoolRef` 实测确认）**：[`packages/plugins/sandbox-providers/kubernetes/manifests/warm-pool-v1beta1.yaml`](../packages/plugins/sandbox-providers/kubernetes/manifests/warm-pool-v1beta1.yaml) 默认位于 `paperclip` 命名空间，而租户 `SandboxClaim` 位于 `paperclip-{companySlug}`。上线前**必须**在目标集群执行 `kubectl explain sandboxclaim.spec.warmPoolRef` 并运行 `--run-claim-smoke` 实测验证；若目标 `agent-sandbox` 版本不支持跨命名空间引用，**必须**改为在活跃租户命名空间内独立实例化 `SandboxWarmPool`（或设立专用数据面命名空间）。
- [x] **门禁 G-3（代码偏差配置对齐 — 代码默认值已闭环）**：[`types.ts`](../packages/plugins/sandbox-providers/kubernetes/src/types.ts) 的 `expertZeroTrust.gatewayProxyPort` 默认值已对齐为 `8443`，[`capacity-admission.ts`](../packages/plugins/sandbox-providers/kubernetes/src/capacity-admission.ts) 的 `readTenantQuotaWatermark` 默认 `quotaName` 已对齐为 `paperclip-quota`，且 [`deploy/k8s/base/kustomization.yaml`](../deploy/k8s/base/kustomization.yaml) 已固化 `PAPERCLIP_K8S_EGRESS_MODE=cilium`（上线时仅需确认实例执行环境 JSON 中已启用 `egressMode: cilium` 与 `gatewayProxyUrl`）。

## 8. 渲染验证与上线步骤

### 8.1 升级前数据库逻辑备份与校验（必填）

执行数据库迁移前，**必须**对外部托管 PostgreSQL 完成 gzip 压缩的逻辑备份，并依次通过 `gzip -t` 完整性检验与 `sha256sum` 校验和登记，将备份文件与 `.sha256` 存档至离线或对象存储恢复点。

### 8.2 渲染、占位符门禁与服务端 Dry-Run

在私有临时目录（`umask 077`）中渲染并校验生产清单，验证完成后立即清理临时文件：

```bash
kubectl kustomize --load-restrictor=LoadRestrictionsNone deploy/k8s/overlays/prod > delegra-prod-rendered.yaml
# 禁止任何未替换的 <...> 占位符残留
! grep -E '<[A-Za-z0-9_.-]+>' delegra-prod-rendered.yaml
kubectl apply --dry-run=server -f delegra-prod-rendered.yaml
```

### 8.3 发布执行路径（Argo CD 主路径 vs 应急引导路径）

- **生产主路径（Argo CD GitOps，推荐）**：通过 `argocd app diff` 与 `argocd app sync` 发布。Argo CD 会先触发 [`paperclip-db-migrate`](../deploy/k8s/base/paperclip-db-migrate-job.yaml)（`PreSync` Hook，`BeforeHookCreation` 自动重建 Job），待迁移完成后再同步主工作负载。
- **应急/首次引导路径（手工 `kubectl`）**：原生 `kubectl apply` 会忽略 Argo CD Hook 且 `Job.spec.template` 不可变，**必须**先清理旧迁移 Job（`kubectl delete job paperclip-db-migrate -n paperclip --ignore-not-found`）、单独应用并等待迁移 Job `Complete`，再应用主清单（禁止一次性 `kubectl apply` 并发下发迁移 Job 与新版 Deployment）。
- **Ingress 前置注意**：[`paperclip-server-ingress.yaml`](../deploy/k8s/base/paperclip-server-ingress.yaml) 通过 `server-snippet` 拦截 `/internal/`，目标集群的 `ingress-nginx` 需开启 `allow-snippet-annotations`（若安全基线禁用 snippet，应改为独立内部监听端口或显式路径策略隔离）。
- **门禁 G-1 降级说明**：若在特殊环境下通过 `DELEGRA_GATEWAY_PROXY_DNS_FANOUT=false` 禁用 DNS 扇出并将 `delegra-gateway-proxy` 临时锁定为 `replicas: 1`，其更新策略应同步设为 `Recreate`（避免 `RollingUpdate` 产生短暂 2 副本窗口）。

### 8.4 冒烟验收

验收脚本 [`scripts/verify-k8s-scheduling-e2e.sh`](../scripts/verify-k8s-scheduling-e2e.sh) 需通过受控运维跳板或本地安全隧道访问控制面（`3100`）与网关代理（`8443`），不得放宽集群内零信任 `NetworkPolicy`；内部鉴权令牌通过非持久化环境变量注入，**禁止**将令牌明文写入命令行历史或脚本文件。

## 9. 可观测性与对称回滚步骤

### 9.1 最小可观测性与审计基线

- **Kubernetes Audit Log**：**必须**记录 `paperclip-server` 对 `pods/exec`、`secrets`、`sandboxclaims` 的全部写/执行事件。
- **关键 SLI 与告警**：监控 `/internal/runner/v1/gateway-authorize` 拒绝/失败率、`/internal/revocations` 广播延迟、暖池就绪数归零时长、Karpenter 裸金属节点扩容失败，以及 Kata-FC 节点 `kata_vg-thinpool` 使用率（`> 80%` 告警）。

### 9.2 对称回滚矩阵

| 组件 | 回滚操作与边界 |
| :--- | :--- |
| **控制面与代理清单/镜像** | 在 GitOps 仓库回退 `deploy/k8s/overlays/prod` 提交并重新同步上一版 `@sha256` 摘要；控制面 `Recreate` 将停旧启新（存在短时鉴权窗口），随后重新执行第 8.4 节只读冒烟验证。 |
| **在途 `SandboxClaim` / 暖池** | 若回滚涉及协议不兼容，先按租户命名空间清理异常 `SandboxClaim` 以避免旧沙箱残留。 |
| **Karpenter `EC2NodeClass`** | 回退 `EC2NodeClass` 清单后，已启动的旧节点不会自动变更，需按需执行 `kubectl drain` 触发 Karpenter 重建节点。 |
| **PostgreSQL 数据库** | 镜像回滚**不会**自动回滚 Drizzle Schema 迁移。若目标版本包含破坏性迁移：**必须**先缩容停服 `paperclip-server` 并清理活跃 `SandboxClaim`，再使用第 8.1 节经 `gzip -t` 与 `sha256sum -c` 校验的逻辑备份恢复数据库，最后回退镜像并恢复副本数。 |

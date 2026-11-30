# Delegra Kubernetes 生产部署方案

> **适用基线**：`hrygo/Delegra:deploy`（`v2026.1117.0` + Kubernetes 智能调度主链路 `#77`–`#85`）  
> **清单位置**：[`deploy/k8s/`](../deploy/k8s/)（Kustomize Base + `staging` / `prod` Overlays）  
> **关联验收**：[`packages/plugins/sandbox-providers/kubernetes/E2E-CLUSTER-ACCEPTANCE.md`](../packages/plugins/sandbox-providers/kubernetes/E2E-CLUSTER-ACCEPTANCE.md) · [`scripts/verify-k8s-scheduling-e2e.sh`](../scripts/verify-k8s-scheduling-e2e.sh)

## 1. 架构概览与打包策略

Delegra 在 Kubernetes 中采用**控制面 + 零信任网关代理 + 多租户单向沙箱执行平面**的分层架构：

- **控制面（`paperclip-server`）**：运行在 `paperclip` 命名空间，通过 `PAPERCLIP_EXECUTION_MODE=kubernetes` 与 `PAPERCLIP_K8S_IN_CLUSTER=true` 在启动阶段强制锁定 Kubernetes 沙箱执行策略（参见 [`server/src/services/execution-policy-bootstrap.ts`](../server/src/services/execution-policy-bootstrap.ts)），并以 Server-Side Apply（SSA）懒加载协调各公司独立的 `paperclip-{companySlug}` 租户命名空间。
- **集群级零信任 AI 网关代理（`delegra-gateway-proxy`）**：运行在 `paperclip` 命名空间（HPA 3–20 副本、PDB `minAvailable: 2`），沙箱 Pod 绝不持有用户模型 API Key，仅持通过 `exec` stdin 原子写入 tmpfs（`/run/delegra-auth/lease-token`, `0600`）的一次性会话 Token，所有模型请求经代理回调控制面 `/internal/runner/v1/gateway-authorize` 逐请求鉴权。
- **弹性计算平面**：基于 `kubernetes-sigs/agent-sandbox` `v1beta1` 的声明式 `SandboxClaim` / `SandboxWarmPool`（严格单向销毁、不回池）+ KEDA 潮汐伸缩 + Karpenter v1 ARM64 双节点池（普通 Graviton 3/4 池与裸金属 `kata-fc` 微虚拟机池）。

### 打包策略：Kustomize Base + Overlays

`deploy/k8s/base/kustomization.yaml` 直接聚合新增控制面/基础设施清单与 `packages/plugins/sandbox-providers/kubernetes/manifests/` 下的 5 份可运行静态清单，避免双份维护导致漂移；不同环境（`staging` / `prod`）通过 `overlays/` 覆盖域名、集群名、副本规模、ExternalSecret 引用及不可变 `@sha256` 镜像摘要。

## 2. 控制面镜像构建契约

根目录 [`Dockerfile`](../Dockerfile) 的默认 `--target production` 阶段**不包含**已编译的 Kubernetes 沙箱插件，且未传入 `PAPERCLIP_BUILD_COMMIT` 时会跳过远程 `provider-pack` 构建。生产控制面镜像必须使用 `cloud` 目标构建并记录不可变摘要：

```bash
docker build \
  --target cloud \
  --build-arg CLOUD_BUNDLED_PLUGINS="kubernetes" \
  --build-arg PAPERCLIP_BUILD_COMMIT="$(git rev-parse HEAD)" \
  --build-arg PAPERCLIP_BUILD_VERSION="v2026.1129.0" \
  -t ghcr.io/hrygo/delegra-server:v2026.1129.0 .
```

## 3. 关键运维约束与已识别对齐项

1. **单控制面实例约束**：按照 [`doc/DELEGRA-OPERATIONS.md`](DELEGRA-OPERATIONS.md) 与插件进程内状态设计（`PriorityBackpressureQueue`、`pendingLeaseTokensByLease`、`readySandboxesByLease`），`paperclip-server` 当前使用 `replicas: 1` 与 `strategy.type: Recreate`，确保旧控制面在释放数据库租约与 RWO PVC 后再启动新实例。
2. **外部化数据库与对象存储**：生产环境必须使用外部托管 PostgreSQL（通过 `DATABASE_URL` 注入；经事务级连接池时设置 `DATABASE_PREPARED_STATEMENTS=false`）及 S3 兼容对象存储（参见 [`docs/deploy/database.md`](../docs/deploy/database.md) 与 [`docs/deploy/storage.md`](../docs/deploy/storage.md)）；数据库迁移关闭自动执行（`PAPERCLIP_MIGRATION_AUTO_APPLY=false`），升级前先完成逻辑备份并通过独立 Job 执行迁移。
3. **Gateway Proxy 端口对齐**：`packages/plugins/sandbox-providers/kubernetes/src/types.ts` 中 `expertZeroTrust.gatewayProxyPort` 默认值为 `8080`，而 `delegra-gateway-proxy.yaml` 监听端口为 `8443`。在环境管理配置中必须显式设置 `gatewayProxyPort: 8443` 及 `gatewayProxyUrl: http://delegra-gateway-proxy.paperclip.svc:8443`（集群内启用 Cilium 透明加密或 TLS 时改用 `https://`）。
4. **多副本 Proxy 撤销广播**：`deploy/k8s/base/delegra-gateway-proxy-headless.yaml` 提供 `delegra-gateway-proxy-headless` 无头服务，供控制面在 HPA 扩缩容（3–20 副本）时发现所有代理 Pod IP 并广播 `/internal/revocations`，确保 `<100ms` 中断在途 SSE 流。
5. **Karpenter `EC2NodeClass` 硬前置条件**：
   - 两个 `EC2NodeClass` 均启用 IMDSv2 且 `httpPutResponseHopLimit: 1`，在宿主机层阻断容器访问云元数据接口。
   - `expert-sandbox-kata-fc-arm64` 专用于 C3/C4 受监管数据裸金属节点，启动脚本强制校验 `getconf PAGESIZE == 4096`、`/dev/kvm` 存在及 Linux Kernel `>= 6.1`，并为 200Gi 独立 EBS 卷初始化 `containerd` `devmapper` thin-pool（`base_image_size = "10GB"`）。
6. **已知待后续代码 PR 收口项**（上线前核对）：
   - `packages/plugins/sandbox-providers/kubernetes/src/capacity-admission.ts` 中 `readTenantQuotaWatermark` 默认读取 `paperclip-tenant-quota`，而 `tenant-orchestrator.ts` 创建的配额名为 `paperclip-quota`，配置 `capacityAdmission` 时需显式指定 `quotaName: "paperclip-quota"`。
   - 生产强制使用 `egressMode: cilium`（标准 `NetworkPolicy` 模式未显式放行 `delegra-gateway-proxy:8443` 且在配置 FQDN 无 CIDR 时回退为公网 TCP 80/443）。
   - `warm-pool-v1beta1.yaml` 默认位于 `paperclip` 命名空间，上线前需按目标集群 `agent-sandbox` 版本确认跨命名空间 `warmPoolRef` 行为，或按租户命名空间实例化暖池。

## 4. 渲染验证与上线步骤

> **Kustomize 跨目录加载说明**：为保持单一事实来源（复用 `packages/plugins/sandbox-providers/kubernetes/manifests/` 而非复制漂移），渲染时需传 `--load-restrictor=LoadRestrictionsNone`（在 Argo CD 中对应 `kustomize.buildOptions: "--load-restrictor=LoadRestrictionsNone"`）。同时 `base/configurations/sandbox-template-images.yaml` 已注册 `SandboxTemplate` CRD 的镜像字段映射，使 overlay 的 `images:` 自动改写暖池摘要。

```bash
# 1. 渲染并校验生产清单（要求提前在 overlays/prod/kustomization.yaml 替换全部 <...> 占位符并填入不可变 @sha256 摘要）
kubectl kustomize --load-restrictor=LoadRestrictionsNone deploy/k8s/overlays/prod > /tmp/delegra-prod-rendered.yaml
# 禁止残留未替换的 <...> 占位符进入生产渲染产物
! grep -E '<[A-Z0-9_]+>' /tmp/delegra-prod-rendered.yaml
kubectl apply --dry-run=server -f /tmp/delegra-prod-rendered.yaml

# 2. 部署前置：确认集群已安装 agent-sandbox >= v1.0.12、Cilium、KEDA、Karpenter v1、External Secrets Operator
kubectl apply -f /tmp/delegra-prod-rendered.yaml

# 3. 执行只读与单向 SandboxClaim 冒烟验收
DELEGRA_GATEWAY_INTERNAL_TOKEN="<token>" \
bash scripts/verify-k8s-scheduling-e2e.sh \
  --namespace paperclip-smoke \
  --control-plane-url http://paperclip-server.paperclip.svc:3100 \
  --proxy-url http://delegra-gateway-proxy.paperclip.svc:8443 \
  --warm-pool-name expert-codex-min-arm64 \
  --run-claim-smoke
```

## 5. 回滚边界

- **清单与控制面镜像回滚**：回退 GitOps 中的 `deploy/k8s/overlays/prod` 提交并重新应用上一版不可变 `@sha256` 镜像摘要；控制面 `Recreate` 策略将优雅排空后恢复旧版本。
- **数据库回滚**：源码与容器镜像回滚不会自动回滚 Drizzle Schema 迁移；若目标版本包含破坏性迁移，必须先停服再从升级前通过 `gzip -t` 与 SHA-256 校验的逻辑备份恢复数据库。

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Copy, RefreshCw } from "lucide-react";
import { environmentNamespace, namespaceFields, usesExpertSandbox, expertImages, expertSandboxErrors, sandboxRecord, setExpertImage } from "@paperclipai/shared";
import { api } from "@/api/client";
import type { AdapterEnvironmentTestResult } from "@paperclipai/shared";

type Config = Record<string, unknown>;
type Cluster = {
  defaults?: Config; cleanup?: string; acquiredAt?: string;
  errors?: string[] | null;
  lastRun?: string | null;
  imageId?: string | null;
  verification?: string | null;
  company: string | null;
  owner: string | null;
  namespaceReadable: boolean;
  managed: boolean;
  mappedClass: string | null;
  classes: Array<{ name: string; policy: string; isDefault: boolean }> | null;
};

export function useCluster(company: string, config: Config, environmentId?: string, agentId?: string) {
  const namespace = environmentNamespace(config, company);
  return useQuery({
    queryKey: ["expert-cluster", company, namespace, environmentId, config.inCluster, agentId],
    queryFn: () => api.get<Cluster>(`/companies/${company}/environments/kubernetes-status?namespace=${encodeURIComponent(namespace)}`
      + (environmentId ? "&environmentId=" + encodeURIComponent(environmentId) : "") + (agentId ? "&agentId=" + encodeURIComponent(agentId) : "")),
    enabled: !!company, retry: false, staleTime: 30_000,
  });
}

function binding(company: string, data?: Cluster) {
  if (!data) return "企业绑定未核实";
  if (company !== data.company) return "服务端 DELEGRA_COMPANY_ID 缺失或不匹配";
  if (!data.namespaceReadable) return "命名空间未核实";
  if (data.owner !== company) return "命名空间企业标签缺失或不匹配";
  if (!data.managed) return "命名空间管理标签不匹配";
  return "";
}

const control = "mt-1 block w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground";
const group = "grid grid-cols-1 gap-3 sm:grid-cols-2";

export function ExpertReadiness({ company, config, connected, pending, result, failed, elapsed, stale, pluginReady, environmentId, agentId }: {
  agentId?: string;
  environmentId?: string;
  company: string; config: Config; connected: boolean; pending: boolean;
  result?: AdapterEnvironmentTestResult; failed: boolean; elapsed?: number; stale: boolean; pluginReady?: boolean;
}) {
  const { data, refetch } = useCluster(company, config, environmentId, agentId);
  const issues = [...new Set([...(usesExpertSandbox(config) ? expertSandboxErrors(config) : []), ...data?.errors ?? []])];
  if (pluginReady === undefined) issues.push("Kubernetes 插件状态未核实");
  else if (!pluginReady) issues.push("Kubernetes 插件未就绪或不可用");
  if (!connected) issues.push("未选择模型连接");
  const bindingIssue = binding(company, data);
  if (bindingIssue) issues.push(bindingIssue);
  const storage = config.workspaceStorageClassName || data?.mappedClass;
  if (!data?.classes) issues.push("存储类未核实");
  else {
    const matches = data.classes.filter(c => storage ? c.name === storage : c.isDefault);
    if (matches.length !== 1) issues.push("无法确定工作区存储类");
    else if (matches[0]?.policy !== "Delete") issues.push("工作区存储类未启用 Delete 回收");
  }
  const status = pending ? "测试中" : stale ? "需重测" : failed || result?.status === "fail" ? "失败"
    : result?.status === "pass" ? "通过" : result ? "有警告" : "未验证";
  return <section className="space-y-2 border-b p-4 text-sm" aria-label="专家就绪检查">
    <strong>专家就绪检查</strong>
    {<button type="button" className="ml-2" title="刷新集群信息" onClick={() => void refetch()}><RefreshCw size={14}/></button>}
    <div className="flex flex-wrap gap-x-6 gap-y-1">
      <span>配置 · {issues.length ? "待核对" : "通过"}</span>
      <span>适配器测试 · {status}{elapsed != null && !pending && !stale && result && " · " + (elapsed / 1000).toFixed(1) + " s"}</span>
    </div>
    {issues.map(issue => <p className="text-xs text-muted-foreground" key={issue}>{issue}</p>)}
    <div className="break-all text-xs text-muted-foreground">
      <p>配置镜像 · {String(config.image || "未设置")}</p>
      <p>该专家最近运行 · {data?.lastRun ?? "暂无运行号"}</p>
      <p>租约清理 · {data?.cleanup ?? "待验证"}</p>
      <p>Pod 镜像 ID · {data?.imageId ?? "待验证"} {data?.verification}</p>
    </div>
  </section>;
}

export function CompanyBinding({company, config}: {company: string; config: Config}) {
  const cluster = useCluster(company, config);
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(company);
      setMessage("已复制");
    } catch {
      const input = document.createElement("textarea");
      input.value = company;
      document.body.appendChild(input);
      try {
        input.select();
        setMessage(document.execCommand?.("copy") ? "已复制" : "请手动复制");
      } finally { input.remove(); }
    }
  }
  const data = cluster.data;
  return <div className="space-y-1 break-all text-xs text-muted-foreground">
    <div className="flex flex-wrap items-center gap-2">
      <strong>企业 UUID</strong><code className="select-all">{company}</code>
      <button type="button" title="复制企业 UUID" onClick={copy}><Copy size={15}/></button>{message}
      {<button type="button" title="刷新集群信息" onClick={() => void cluster.refetch()}><RefreshCw size={15}/></button>}
    </div>
    {config.provider === "kubernetes" || config.inCluster !== undefined ? <p>{environmentNamespace(config,company)} · {cluster.isFetching ? "正在核对集群" : binding(company, data) || "企业与沙箱空间绑定一致"}</p> : null}
    {data && <p>服务端 · {data.company ?? "未配置"}　空间标签 · {data.owner ?? "未核实"}　管理标签 · {data.managed ? "一致" : "未核实"}</p>}
  </div>;
}

export function ExpertSandboxFields({ config, company, onChange }: {
  config: Config; company: string; onChange: (value: Config) => void;
}) {
  const cluster = useCluster(company, config);
  const data = cluster.data;
  const defaults = data?.classes?.filter(c => c.isDefault);
  const storage = config.workspaceStorageClassName || data?.mappedClass || (defaults?.length === 1 && defaults[0]?.name);
  const policy = data?.classes?.find(c => c.name === storage)?.policy;
  const images = expertImages(config);
  const update = (patch: Config) => onChange({ ...config, ...patch });
  const resource = sandboxRecord(config.defaultResources);
  const zero = sandboxRecord(config.expertZeroTrust);
  const zeroTrustOn = zero.enabled === true;
  const [zeroTrustOpen, setZeroTrustOpen] = useState(zeroTrustOn);
  useEffect(() => { if (zeroTrustOn) setZeroTrustOpen(true); }, [zeroTrustOn]);
  const warm = sandboxRecord(config.warmPool);
  function select(label: string, key: string, choices: string[]) {
    return <label>{label}<select className={control} value={String(config[key] ?? "")}
      onChange={e => update({ [key]: e.target.value })}>
      <option disabled value="">未设置</option>
      {choices.map(item => <option key={item}>{item}</option>)}
    </select></label>;
  }
  function flag(label: string, value: unknown, save: (v: boolean) => void) {
    return <label>{label}<select className={control} value={typeof value === "boolean" ? String(value) : ""}
      onChange={e => save(e.target.value === "true")}>
      <option disabled value="">未设置</option><option value="false">关闭</option><option value="true">开启</option>
    </select></label>;
  }
  return <section className="space-y-4 border-y py-4 text-sm">
    <h3 className="font-medium">基础配置</h3>
    <div className={group}>
      {flag("集群内连接",config.inCluster,v=>update({inCluster:v}))}
      {select("执行后端","backend",["sandbox-cr","job"])}
      <label>命名空间<input className={control} maxLength={63} value={environmentNamespace(config,company)}
        onChange={e=>update(namespaceFields(e.target.value.trim()))}/></label>
    </div>
    {config.inCluster !== true && <p>绑定和存储信息来自控制面所在集群，外部集群需另行核实。</p>}
    <CompanyBinding company={company} config={config}/>
    <h3 className="font-medium">沙箱运行镜像</h3>
    {!usesExpertSandbox(config) ? <input className={control} aria-label="默认镜像"
      value={String(config.image ?? "")} onChange={e=>update({image:e.target.value.trim()})}/> : images.length > 1 ? <div className="space-y-2">
      <p>两个适配器使用不同镜像。保留原值，或选择统一使用的镜像。</p>
      {images.map(image => <button key={image} type="button" className="block break-all text-left text-xs underline"
        onClick={() => { if (window.confirm("确认两个适配器都改用 " + image + "？")) onChange(setExpertImage(config, image)); }}>{image}</button>)}
    </div> : <input className={control} aria-label="沙箱运行镜像" placeholder="registry/repository@sha256:…"
      value={images[0] ?? String(config.image ?? "")}
      onChange={e => onChange(setExpertImage(config, e.target.value.trim()))} />}
    {usesExpertSandbox(config) && <p className="text-xs text-muted-foreground">paperclip_runner · opencode_local · 仅新沙箱生效</p>}
    <div className={group}>
      {select("节点架构", "nodeArch", ["arm64", "amd64", "any"])}
      {select("Sandbox API", "sandboxApiVersion", ["agents.x-k8s.io/v1alpha1", "agents.x-k8s.io/v1beta1"])}
      {flag("强制镜像摘要", config.requireImmutableDigest ?? true, v => update({ requireImmutableDigest: v }))}
      {select("Runner 生命周期", "runnerLifecycleMode", ["per_turn"])}
      {flag("租约复用", config.reuseLease, v => update({ reuseLease: v }))}
      {flag("预热池", warm.enabled, v => update({ warmPool: { ...warm, enabled: v } }))}
    </div>
    <details open={zeroTrustOpen} onToggle={e => setZeroTrustOpen(e.currentTarget.open)}
      className="rounded-md border p-3">
      <summary className="cursor-pointer text-sm font-medium">
        零信任代理（可选）· {zeroTrustOn ? "已开启" : "关闭"}
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-xs text-muted-foreground">默认关闭，模型请求直连；开启后模型请求经集群零信任网关代理转发。</p>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={zeroTrustOn}
            onChange={e => update({ expertZeroTrust: { ...zero, enabled: e.target.checked } })}/>
          启用零信任代理
        </label>
        {zeroTrustOn && <div className={group}>
          <label>代理命名空间<input className={control} value={String(zero.gatewayProxyNamespace ?? "")}
            onChange={e=>update({expertZeroTrust:{...zero,gatewayProxyNamespace:e.target.value}})}/></label>
          <label>代理端口<input className={control} type="number" min={1} max={65535} value={String(zero.gatewayProxyPort ?? "")}
            onChange={e=>update({expertZeroTrust:{...zero,gatewayProxyPort:Number(e.target.value)}})}/></label>
          <label>隔离代理地址<input className={control} placeholder="http://" value={String(zero.gatewayProxyUrl ?? "")}
            onChange={e => update({ expertZeroTrust: { ...zero, gatewayProxyUrl: e.target.value } })}/></label>
        </div>}
      </div>
    </details>
    <h3 className="font-medium">工作区与资源</h3>
    <div className={group}>
      <label>StorageClass<input className={control} list="expert-storage-classes" value={String(config.workspaceStorageClassName ?? "")}
        placeholder={String(storage || "集群默认")} onChange={e => update({ workspaceStorageClassName: e.target.value.trim() })}/></label>
      <datalist id="expert-storage-classes">{data?.classes?.map(c => <option key={c.name} value={c.name}>{c.policy}</option>)}</datalist>
      <label>工作区容量 (Gi)<input className={control} type="number" min="1" placeholder="8"
        value={String(config.workspaceSizeLimit ?? "").replace(/Gi$/, "")}
        onChange={e => update({workspaceSizeLimit: e.target.value ? e.target.value + "Gi" : ""})}/></label>
      {(["requests", "limits"] as const).flatMap(kind => ["cpu", "memory"].map(key => {
        const values = sandboxRecord(resource[kind]);
        return <label key={kind + key}>{key === "cpu" ? "CPU" : "内存"}{kind === "requests" ? "请求" : "上限"}
          <input className={control} value={String(values[key] ?? "")} onChange={e => update({
            defaultResources: { ...resource, [kind]: { ...values, [key]: e.target.value } },
          })}/></label>;
      }))}
    </div>
    <p className="text-xs text-muted-foreground">
      {config.workspaceStorageClassName ? "环境指定" : data?.mappedClass ? "空间映射" : "集群默认"} · {String(storage || "未知")} ·
      {policy === "Retain" ? " Retain，删除 PVC 后仍保留底层卷" : policy ?? " 回收策略未核实"}
    </p>
    <h3 className="font-medium">网络与镜像准入</h3>
    {select("出站策略","egressMode",["standard","cilium"])}
    {(["egressAllowCidrs","imageAllowList"] as const).map(k=><label className="block" key={k}>{k==="egressAllowCidrs"?"允许出站 CIDR":"镜像白名单"}
      <textarea className={control} defaultValue={Array.isArray(config[k])?config[k].join("\n"):""} key={k==="imageAllowList"?images.join():k}
        onChange={e=>update({[k]:e.target.value.split("\n").map(v=>v.trim()).filter(Boolean)})}/></label>)}
    {usesExpertSandbox(config) && expertSandboxErrors(config).map(e => <p key={e} className="text-xs text-destructive">{e}</p>)}
  </section>;
}

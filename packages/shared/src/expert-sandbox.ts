type Config = Record<string, unknown>;
export const expertAdapters = ["paperclip_runner", "opencode_local"];

export function sandboxRecord(value: unknown): Config {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Config : {};
}

export function sandboxAdapters(config: Config): Config[] {
  return Array.isArray(config.adapters) ? config.adapters.map(sandboxRecord) : [];
}

export function usesExpertSandbox(config: Config) {
  return config.adapterType === "opencode_local" && sandboxAdapters(config).some(a =>
    a.adapterType === "paperclip_runner" && a.enabled !== false);
}

export function environmentNamespace(config: Config, companyId: string) {
  return String(config.namespacePrefix ?? "paperclip-") + String(config.companySlug ?? companyId);
}

export function namespaceFields(name: string) {
  const split = Math.min(32, Math.max(0, name.length - 32, name.lastIndexOf("-") + 1));
  return {namespacePrefix: name.slice(0, split), companySlug: name.slice(split)};
}

export function expertZeroTrustEnabled(config: Config): boolean {
  return sandboxRecord(config.expertZeroTrust).enabled === true;
}

export function newOpenCodeSandbox(defaults: Config = {}): Config {
  return {
    adapterType: "opencode_local", inCluster: true,
    adapters: expertAdapters.map(adapterType => ({adapterType, enabled:true, probeCommand:["node","--version"]})),
    namespacePrefix: defaults.namespacePrefix ?? "paperclip-", companySlug: defaults.companySlug ?? "", nodeArch: defaults.nodeArch ?? "any",
    backend: "sandbox-cr", sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
    runnerLifecycleMode: "per_turn", reuseLease: false, warmPool: { enabled: false },
    requireImmutableDigest: true, egressMode: "standard",
    workspaceSizeLimit: "8Gi", workspaceStorageClassName: defaults.workspaceStorageClassName ?? "",
    defaultResources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "2", memory: "4Gi" } },
    expertZeroTrust: {
      enabled: false, gatewayProxyNamespace: defaults.gatewayProxyNamespace ?? "paperclip", gatewayProxyPort: 8443,
      ...(defaults.gatewayProxyUrl ? { gatewayProxyUrl: defaults.gatewayProxyUrl } : {}),
    },
  };
}

export function expertImages(config: Config): string[] {
  return [...new Set(sandboxAdapters(config)
    .filter(a => expertAdapters.includes(String(a.adapterType)))
    .map(a => a.runtimeImage).filter((v): v is string => typeof v === "string" && !!v))];
}

export function setExpertImage(config: Config, image: string): Config {
  const adapters = sandboxAdapters(config);
  const other = adapters.filter(a => !expertAdapters.includes(String(a.adapterType)));
  const old = expertImages(config);
  const keep = (Array.isArray(config.imageAllowList) ? config.imageAllowList : [])
    .filter(entry => !old.includes(entry) || other.some(a => a.runtimeImage === entry));
  return {
    ...config, image,
    imageAllowList: [...new Set(image ? [...keep, image] : keep)],
    adapters: [...other, ...expertAdapters.map(adapterType => ({
      probeCommand: ["node", "--version"],
      ...adapters.find(a => a.adapterType === adapterType),
      adapterType, enabled: true, runtimeImage: image,
    }))],
  };
}

export function expertIsolationErrors(config: Config) {
  const errors: string[] = [];
  if (config.backend !== "sandbox-cr") errors.push("执行后端需选择 sandbox-cr");
  if (config.sandboxApiVersion !== "agents.x-k8s.io/v1alpha1" && config.sandboxApiVersion !== "agents.x-k8s.io/v1beta1")
    errors.push("请选择 Sandbox API 版本");
  if (config.runnerLifecycleMode !== "per_turn") errors.push("Runner 生命周期需按轮执行");
  if (config.reuseLease !== false) errors.push("请明确关闭租约复用");
  if (sandboxRecord(config.warmPool).enabled === true) errors.push("请关闭预热池");
  return errors;
}

export function expertSandboxErrors(config: Config) {
  const errors = expertIsolationErrors(config);
  if (usesExpertSandbox(config)) {
    if (!config.inCluster && !config.kubeconfig) errors.push("请选择集群内连接或填写 kubeconfig");
    if (!/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(environmentNamespace(config,"")) || !config.companySlug)
      errors.push("请核对命名空间名称");
    if (!config.image || expertImages(config).some(image => image !== config.image))
      errors.push("请统一沙箱与两个适配器的镜像");
  }
  if (config.workspaceStorageClassName && (String(config.workspaceStorageClassName).length > 253 ||
    !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/.test(String(config.workspaceStorageClassName))))
    errors.push("请核对 StorageClass 名称");
  if (Array.isArray(config.egressAllowCidrs) && config.egressAllowCidrs.some(cidr =>
    typeof cidr !== "string" || !/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(cidr) ||
    Number(cidr.split("/")[1]) > 32 || cidr.split("/")[0]!.split(".").some(part => Number(part) > 255)))
    errors.push("请逐行填写有效的 IPv4 CIDR");
  if (config.workspaceSizeLimit && !/^[1-9]\d*Gi$/.test(String(config.workspaceSizeLimit)))
    errors.push("工作区容量需要正整数 Gi");
  if (expertZeroTrustEnabled(config)) {
    const rawGateway = sandboxRecord(config.expertZeroTrust).gatewayProxyUrl;
    const gateway = typeof rawGateway === "string" ? rawGateway.trim() : "";
    if (!/^https?:\/\//.test(gateway) || !URL.canParse(gateway))
      errors.push("隔离服务地址需为有效的 HTTP 或 HTTPS URL");
  }
  const adapters = sandboxAdapters(config);
  for (const type of expertAdapters) {
    const matches = adapters.filter(a => a.adapterType === type);
    const image = matches[0]?.runtimeImage;
    if (matches.length !== 1 || matches[0]?.enabled === false || typeof image !== "string" || !image)
      errors.push(type + " 需配置一个启用的运行镜像");
    else if (config.requireImmutableDigest !== false && !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image))
      errors.push(type + " 需要完整的仓库地址和 sha256 摘要");
    else if (!Array.isArray(config.imageAllowList) || !config.imageAllowList.includes(image))
      errors.push(type + " 运行镜像未加入白名单");
  }
  return errors;
}

import { describe, expect, it } from "vitest";
import {
  assertRunGenerationFence,
  buildIsolatedEmployeeTaskExecutionContext,
  createEmployeeExpertIsolationBinding,
  createRuntimeIsolationProbe,
  employeeExpertIsolationBindingMatchesEnvironmentConfig,
  employeeExpertIsolationBindingsCompatible,
  employeeExpertIsolationBindingsEqual,
  employeeExpertIsolationContractDigest,
  evaluateEmployeeExpertIsolationBindingCompatibility,
  isVerifiedKubernetesEmployeeExpertEnvironment,
  isVerifiedKubernetesPerTaskIsolationProvider,
  resolveEmployeeExpertIsolationEnvironmentId,
  type IsolatedEmployeeTaskExecutionContext,
  type EmployeeExpertIsolationBinding,
  type ReadOnlyReuseRefSnapshot,
} from "../services/employee-expert-isolation.js";
import {
  createEmployeeExpertsService,
  type EmployeeCredentialContext,
} from "../services/employee-experts.js";
import { createInMemoryEmployeeExpertsStore } from "../services/employee-experts-store.js";
import { assembleExpertSessionContext } from "../services/employee-expert-context-assembler.js";

const CRED: EmployeeCredentialContext = {
  instanceId: "delegra-prod-cn-01",
  orgId: "org_01",
  issuer: "https://iam.corp.example",
  subject: "emp_10086",
  verifiedAt: "2026-11-25T08:00:00Z",
  validUntil: "2026-11-25T08:05:00Z",
  activeOrgIds: ["org_01"],
};

describe("Delegra #96: per-task runner isolation, runGeneration fencing, read-only reuseRefs, and 503 fail-closed probe (CORP-DSH-EXPERT-001 §6.2)", () => {
  function buildService(opts?: {
    isolationVerified?: boolean;
    resolveIsolationBinding?: (target: { orgId: string; expertId: string; environmentId?: string }) => Promise<EmployeeExpertIsolationBinding | null>;
    allowedRefs?: Record<string, { sourceAttribution: string; contentSnapshot: string }>;
  }) {
    const store = createInMemoryEmployeeExpertsStore();
    const allowedRefs = opts?.allowedRefs ?? {
      "ref_doc_allowed": {
        sourceAttribution: "doc:Q4-Finance-Summary",
        contentSnapshot: "Q4 revenue grew 18% YoY.",
      },
    };
    const svc = createEmployeeExpertsService({
      store,
      verifyCredential: () => CRED,
      listOrgExperts: async () => ({
        catalogVersion: "cv_1",
        completeness: "complete",
        items: [
          {
            expertId: "exp_fin_01",
            displayName: "财务分析专家",
            disambiguation: null,
            summary: { disclosureState: "available", responsibility: null, capabilities: [], toolScope: [], updatedAt: null },
            access: { readable: true, callableInOrg: true, callableReason: "granted", authContinuityDigest: "sha256:1" },
            availability: { acceptingTasks: "accepting", reason: null },
          },
        ],
      }),
      isIsolationVerified: () => opts?.isolationVerified ?? true,
      ...(opts?.resolveIsolationBinding ? { resolveIsolationBinding: opts.resolveIsolationBinding } : {}),
      authorizeReuseRef: async (refId) => {
        const entry = allowedRefs[refId];
        return entry ? { allowed: true, ...entry } : { allowed: false };
      },
      now: () => Date.parse("2026-11-25T08:01:00Z"),
    });
    return { svc, store };
  }

  it("imports only completed private turns from the same verified expert conversation", async () => {
    const { svc, store } = buildService();
    const request = {
      bearerToken: "tok", orgId: "org_01", expertId: "exp_fin_01", delegationScope: "project:proj_A",
      originSessionRef: "chat-A", requestId: "first", taskText: "K583 budget 276", payloadDigest: "sha256:first",
    };
    const first = await svc.createTask(request);
    const read = store.findTaskById;
    const source = (await read(first.body.taskId))!;
    const prior = { ...source, status: "completed" as const, result: { summary: "noted", hidden: "private" } };
    const next = { ...request, requestId: "second", payloadDigest: "sha256:second", taskText: "change budget to 415",
      reuseRefs: ["dsh-turn:" + source.taskId] };
    for (const field of ["orgId", "instanceId", "issuer", "responsibleUserId", "expertId", "delegationScope", "originSessionRef"]) {
      store.findTaskById = async () => ({ ...prior, [field]: "different" });
      await expect(svc.createTask(next)).rejects.toMatchObject({ code: "EXPERT_CALL_FORBIDDEN" });
    }
    store.findTaskById = read;
    await expect(svc.createTask(next)).rejects.toMatchObject({ code: "EXPERT_TASK_STATE_CONFLICT" });
    Object.assign(source, prior);
    const second = await svc.createTask(next);
    expect(second.body).toMatchObject({ taskId: source.taskId, runGeneration: 2, requestId: "second" });
    expect((await svc.createTask(next)).body.idempotentReplay).toBe(true);
    const [, intent] = await store.listDispatchIntents(second.body.taskId);
    expect(intent?.payload.reuseRefSnapshots).toMatchObject([{
      readOnly: true, contentSnapshot: JSON.stringify({ user: "K583 budget 276", assistant: "noted" }),
    }]);
    const updated = (await read(second.body.taskId))!;
    expect(updated.result).toBeNull();
    Object.assign(updated, { status: "completed", result: { summary: "updated" } });
    const third = await svc.createTask({ ...request, requestId: "third", payloadDigest: "sha256:third",
      reuseRefs: ["dsh-turn:" + source.taskId + ":2"], taskText: "Which project and current budget?" });
    expect(third.body).toMatchObject({ taskId: source.taskId, runGeneration: 3 });
    const current = (await read(third.body.taskId))!;
    const [, , dispatch] = await store.listDispatchIntents(current.taskId);
    const context = assembleExpertSessionContext({
      task: current, currentTurnTaskText: String(dispatch!.payload.taskText), intentKind: "followup",
      expertProfile: { orgId: request.orgId, expertId: request.expertId, expertName: "Finance", delegationScope: request.delegationScope },
      reuseRefSnapshots: dispatch!.payload.reuseRefSnapshots as ReadOnlyReuseRefSnapshot[],
    });
    expect(context.composedPrompt).toMatch(/K583 budget 276[\s\S]*change budget to 415[\s\S]*Which project/);
    expect(context.composedPrompt).not.toContain('"hidden"');
    expect(context.taskKey).toEqual(buildIsolatedEmployeeTaskExecutionContext(prior).threadId);
    await expect(svc.getTaskByRequest(request)).rejects.toMatchObject({ code: "EXPERT_TASK_STATE_CONFLICT" });
    await expect(svc.createTask(request)).rejects.toMatchObject({ code: "EXPERT_TASK_STATE_CONFLICT" });
    expect((await store.listDispatchIntents(current.taskId))).toHaveLength(3);
    Object.assign(current, { status: "failed" });
    const replacement = await svc.createTask({ ...request, requestId: "retry", payloadDigest: "sha256:retry" });
    expect(replacement.body.taskId).not.toBe(current.taskId);
    expect(replacement.body.runGeneration).toBe(1);
  });

  it("pins an isolation contract that survives non-isolation upgrades and rejects isolation-critical drift", async () => {
    const environmentConfig = {
      provider: "kubernetes",
      backend: "sandbox-cr",
      runnerLifecycleMode: "per_turn",
      reuseLease: false,
      sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
      warmPool: { enabled: false },
      expertZeroTrust: { enabled: true },
      namespacePrefix: "delegra-",
      companySlug: "lab",
      inCluster: true,
      image: "registry.example/expert:old",
      imageAllowList: ["registry.example/expert:old"],
    };
    const provider = {
      pluginId: "plugin-k8s-1",
      pluginKey: "paperclip.kubernetes-sandbox-provider",
      pluginVersion: "1.0.0",
      manifestDigest: "a".repeat(64),
      driverKey: "kubernetes",
      perTaskIsolation: true as const,
      reusableLeases: false as const,
      supportedMethods: ["environmentDestroyLease", "environmentAcquireLease", "environmentReleaseLease"],
    };
    const binding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig,
      provider,
    });
    let currentBinding: EmployeeExpertIsolationBinding = binding;
    const { svc, store } = buildService({ resolveIsolationBinding: async () => currentBinding });
    const accepted = await svc.createTask({
      bearerToken: "tok",
      orgId: "org_01",
      expertId: "exp_fin_01",
      delegationScope: "project:proj_A",
      requestId: "req_pinned",
      taskText: "Start private expert task",
      payloadDigest: "sha256:pinned",
    });
    const [initial] = await store.listDispatchIntents(accepted.body.taskId);
    expect(initial?.payload.isolationBinding).toEqual(binding);

    await svc.createFollowup({
      bearerToken: "tok",
      orgId: "org_01",
      taskId: accepted.body.taskId,
      requestId: "req_followup_pinned",
      taskText: "Continue in the same isolated environment",
      payloadDigest: "sha256:followup-pinned",
    });
    const intents = await store.listDispatchIntents(accepted.body.taskId);
    expect(intents.find((intent) => intent.kind === "followup")?.payload.isolationBinding).toEqual(binding);

    // Non-isolation environment config changes and plugin release metadata
    // drift are compatible; the followup is upgraded to the current binding.
    const upgradedBinding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: {
        ...environmentConfig,
        image: "registry.example/expert:new",
        imageAllowList: ["registry.example/expert:new"],
        workspaceStorageClassName: "fast-ssd",
        defaultResources: { limits: { cpu: "4", memory: "8Gi" }, requests: { cpu: "200m", memory: "512Mi" } },
        egressAllowCidrs: ["10.0.0.0/8"],
        egressAllowFqdns: ["api.deepseek.com"],
      },
      provider: {
        ...provider,
        pluginId: "plugin-k8s-2",
        pluginVersion: "2.1.0",
        manifestDigest: "b".repeat(64),
        supportedMethods: [...provider.supportedMethods, "environmentSyncIn", "environmentSyncOut"],
      },
    });
    expect(employeeExpertIsolationBindingsEqual(binding, upgradedBinding)).toBe(false);
    expect(employeeExpertIsolationBindingsCompatible(binding, upgradedBinding)).toBe(true);
    currentBinding = upgradedBinding;
    await svc.createFollowup({
      bearerToken: "tok",
      orgId: "org_01",
      taskId: accepted.body.taskId,
      requestId: "req_followup_upgraded",
      taskText: "Continue after non-isolation upgrade",
      payloadDigest: "sha256:followup-upgraded",
    });
    const upgradedIntents = await store.listDispatchIntents(accepted.body.taskId);
    const followupIntents = upgradedIntents.filter((intent) => intent.kind === "followup");
    expect(followupIntents.at(-1)?.payload.isolationBinding).toEqual(upgradedBinding);

    // An isolation-critical change (backend job) still fails closed.
    const driftedBinding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: { ...environmentConfig, backend: "job" },
      provider,
    });
    currentBinding = driftedBinding;
    await expect(svc.createFollowup({
      bearerToken: "tok",
      orgId: "org_01",
      taskId: accepted.body.taskId,
      requestId: "req_followup_drift",
      taskText: "Must not change isolation contract",
      payloadDigest: "sha256:followup-drift",
    })).rejects.toMatchObject({ code: "EXPERT_ISOLATION_UNVERIFIED", status: 503 });
    expect((await store.listDispatchIntents(accepted.body.taskId)).some((intent) =>
      (intent.payload as { requestId?: string }).requestId === "req_followup_drift")).toBe(false);
  });

  it("uses the latest persisted non-cancel intent binding so legacy tasks enforce critical changes after the first upgrade followup", async () => {
    const environmentConfig = {
      provider: "kubernetes",
      backend: "sandbox-cr",
      sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
      runnerLifecycleMode: "per_turn",
      reuseLease: false,
      warmPool: { enabled: false },
      namespacePrefix: "delegra-",
      companySlug: "lab",
      inCluster: true,
      expertZeroTrust: { enabled: false },
      image: "registry.example/expert:old",
    };
    const provider = {
      pluginId: "plugin-k8s-1",
      pluginKey: "paperclip.kubernetes-sandbox-provider",
      pluginVersion: "1.0.0",
      manifestDigest: "a".repeat(64),
      driverKey: "kubernetes",
      perTaskIsolation: true as const,
      reusableLeases: false as const,
      supportedMethods: ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease"],
    };
    const fullLegacy = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-legacy",
      environmentConfig,
      provider,
    });
    const { isolationContractDigest: _digest, ...legacyBinding } = fullLegacy;
    let currentBinding: EmployeeExpertIsolationBinding = legacyBinding as EmployeeExpertIsolationBinding;
    const { svc, store } = buildService({ resolveIsolationBinding: async () => currentBinding });
    const accepted = await svc.createTask({
      bearerToken: "tok",
      orgId: "org_01",
      expertId: "exp_fin_01",
      delegationScope: "project:proj_A",
      requestId: "req_legacy_initial",
      taskText: "Legacy task before contract digest",
      payloadDigest: "sha256:legacy-initial",
    });
    const upgradedBinding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-legacy",
      environmentConfig: { ...environmentConfig, image: "registry.example/expert:new" },
      provider: {
        ...provider,
        pluginVersion: "2.0.0",
        manifestDigest: "b".repeat(64),
        supportedMethods: [...provider.supportedMethods, "environmentSyncIn"],
      },
    });
    currentBinding = upgradedBinding;
    await svc.createFollowup({
      bearerToken: "tok",
      orgId: "org_01",
      taskId: accepted.body.taskId,
      requestId: "req_legacy_upgrade_followup",
      taskText: "First followup after upgrade",
      payloadDigest: "sha256:legacy-upgrade-followup",
    });
    const followupAfterUpgrade = (await store.listDispatchIntents(accepted.body.taskId))
      .filter((intent) => intent.kind === "followup")
      .at(-1);
    expect(followupAfterUpgrade?.payload.isolationBinding).toEqual(upgradedBinding);
    expect((followupAfterUpgrade?.payload.isolationBinding as EmployeeExpertIsolationBinding).isolationContractDigest)
      .toBe(upgradedBinding.isolationContractDigest);

    // After the first followup persisted the digest-bearing binding, a later
    // isolation-critical change must be rejected even though the initial
    // intent was a legacy binding.
    currentBinding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-legacy",
      environmentConfig: { ...environmentConfig, namespacePrefix: "other-" },
      provider,
    });
    await expect(svc.createFollowup({
      bearerToken: "tok",
      orgId: "org_01",
      taskId: accepted.body.taskId,
      requestId: "req_legacy_critical_drift",
      taskText: "Second followup after critical change",
      payloadDigest: "sha256:legacy-critical-drift",
    })).rejects.toMatchObject({ code: "EXPERT_ISOLATION_UNVERIFIED", status: 503 });
    expect((await store.listDispatchIntents(accepted.body.taskId)).some((intent) =>
      (intent.payload as { requestId?: string }).requestId === "req_legacy_critical_drift")).toBe(false);
  });

  it("canonicalizes and validates persisted isolation binding contracts", () => {
    const provider = {
      pluginId: "plugin-k8s-1",
      pluginKey: "paperclip.kubernetes-sandbox-provider",
      pluginVersion: "1.0.0",
      manifestDigest: "a".repeat(64),
      driverKey: "kubernetes",
      perTaskIsolation: true as const,
      reusableLeases: false as const,
      supportedMethods: ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease"],
    };
    const left = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: { warmPool: { enabled: false }, reuseLease: false },
      provider,
    });
    const right = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: { reuseLease: false, warmPool: { enabled: false } },
      provider: { ...provider, supportedMethods: [...provider.supportedMethods].reverse() },
    });
    expect(employeeExpertIsolationBindingsEqual(left, right)).toBe(true);
    expect(employeeExpertIsolationBindingsEqual(left, {
      ...right,
      provider: { ...right.provider, supportedMethods: ["environmentAcquireLease"] },
    })).toBe(false);
    expect(employeeExpertIsolationBindingsEqual(left, {
      ...right,
      provider: { ...right.provider, pluginVersion: "2.0.0" },
    })).toBe(false);
    // Compatibility allows release metadata drift while current provider still
    // satisfies the per-task isolation contract.
    expect(employeeExpertIsolationBindingsCompatible(left, {
      ...right,
      provider: {
        ...right.provider,
        pluginId: "plugin-k8s-2",
        pluginVersion: "2.0.0",
        manifestDigest: "b".repeat(64),
        supportedMethods: [...provider.supportedMethods, "environmentSyncIn"],
      },
    })).toBe(true);
    expect(evaluateEmployeeExpertIsolationBindingCompatibility(left, {
      ...right,
      environmentId: "env-k8s-2",
    })).toMatchObject({ compatible: false, reason: "environment_mismatch" });
    expect(evaluateEmployeeExpertIsolationBindingCompatibility(left, {
      ...right,
      isolationContractDigest: "c".repeat(64),
    })).toMatchObject({ compatible: false, reason: "isolation_contract_changed" });
    expect(evaluateEmployeeExpertIsolationBindingCompatibility(left, {
      ...right,
      provider: { ...right.provider, perTaskIsolation: false },
    })).toMatchObject({ compatible: false, reason: "invalid_binding" });
    expect(evaluateEmployeeExpertIsolationBindingCompatibility(left, null))
      .toMatchObject({ compatible: false, reason: "invalid_binding" });
  });

  it("treats non-isolation environment changes as allowed and isolation-critical changes as fail-closed", () => {
    const config = {
      provider: "kubernetes",
      backend: "sandbox-cr",
      sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
      runnerLifecycleMode: "per_turn",
      reuseLease: false,
      warmPool: { enabled: false },
      namespacePrefix: "delegra-",
      companySlug: "lab",
      inCluster: true,
      expertZeroTrust: { enabled: false },
      image: "registry.example/expert:old",
      imageAllowList: ["registry.example/expert:old"],
      workspaceStorageClassName: "local-path",
      workspaceSizeLimit: "8Gi",
      defaultResources: { limits: { cpu: "2", memory: "4Gi" } },
      egressAllowCidrs: ["0.0.0.0/0"],
      egressAllowFqdns: [],
      serviceAccountAnnotations: { "eks.amazonaws.com/role-arn": "arn:old", team: "lab" },
      adapters: [{ adapterType: "paperclip_runner", runtimeImage: "registry.example/expert:old" }],
    };
    const provider = {
      pluginId: "plugin-k8s-1",
      pluginKey: "paperclip.kubernetes-sandbox-provider",
      pluginVersion: "1.0.0",
      manifestDigest: "a".repeat(64),
      driverKey: "kubernetes",
      perTaskIsolation: true as const,
      reusableLeases: false as const,
      supportedMethods: ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease"],
    };
    const binding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: config,
      provider,
    });

    const nonIsolationChanged = {
      ...config,
      image: "registry.example/expert:new",
      imageAllowList: ["registry.example/expert:new"],
      adapters: [{ adapterType: "paperclip_runner", runtimeImage: "registry.example/expert:new" }],
      workspaceStorageClassName: "fast-ssd",
      workspaceSizeLimit: "16Gi",
      defaultResources: { limits: { cpu: "4", memory: "8Gi" } },
      egressAllowCidrs: ["10.0.0.0/8"],
      egressAllowFqdns: ["api.deepseek.com"],
      serviceAccountAnnotations: { team: "lab", "eks.amazonaws.com/role-arn": "arn:old" },
      podActivityDeadlineSec: 1200,
    };
    expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(binding, nonIsolationChanged)).toBe(true);
    // Environment envVars are part of the isolation contract digest (not silently ignored).
    expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(binding, nonIsolationChanged, {})).toBe(true);
    expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(binding, nonIsolationChanged, { MODEL_ENDPOINT: "https://new.example" })).toBe(false);
    expect(employeeExpertIsolationBindingsCompatible(binding, createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: nonIsolationChanged,
      environmentEnvVars: { MODEL_ENDPOINT: "https://new.example" },
      provider,
    }))).toBe(false);
    expect(employeeExpertIsolationBindingsCompatible(binding, createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: nonIsolationChanged,
      provider,
    }))).toBe(true);
    // Fields ignored while zero-trust is disabled / inCluster is true do not drift.
    expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(binding, {
      ...config,
      kubeconfig: "apiVersion: v1",
      expertZeroTrust: { enabled: false, gatewayProxyUrl: "http://ignored.test" },
    })).toBe(true);

    const isolationCriticalChanges = [
      { backend: "job" },
      { sandboxApiVersion: "agents.x-k8s.io/v1beta1" },
      { runnerLifecycleMode: "per_session" },
      { reuseLease: true },
      { warmPool: { enabled: true } },
      { namespacePrefix: "other-" },
      { companySlug: "other" },
      { inCluster: false, kubeconfig: "apiVersion: v1" },
      { runtimeClassName: "kata-fc" },
      { serviceAccountAnnotations: { "eks.amazonaws.com/role-arn": "arn:new", team: "lab" } },
      { serviceAccountAnnotations: { "eks.amazonaws.com/role-arn": "arn:old" } },
      { expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy.test", gatewayProxyNamespace: "paperclip", gatewayProxyPort: 8443, leaseTokenPath: "/run/token" } },
    ];
    for (const change of isolationCriticalChanges) {
      const changedConfig = { ...config, ...change };
      const current = createEmployeeExpertIsolationBinding({
        environmentId: "env-k8s-1",
        environmentConfig: changedConfig,
        provider,
      });
      expect(employeeExpertIsolationBindingsCompatible(binding, current)).toBe(false);
      expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(binding, changedConfig)).toBe(false);
    }
    const zeroTrustEnabled = {
      ...config,
      expertZeroTrust: {
        enabled: true,
        gatewayProxyUrl: "http://proxy-a.test",
        gatewayProxyNamespace: "paperclip",
        gatewayProxyPort: 8443,
        leaseTokenPath: "/run/delegra-auth/lease-token",
      },
    };
    const ztBinding = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: zeroTrustEnabled,
      provider,
    });
    for (const zeroTrustChange of [
      { enabled: false, gatewayProxyUrl: "http://proxy-a.test", gatewayProxyNamespace: "paperclip", gatewayProxyPort: 8443, leaseTokenPath: "/run/delegra-auth/lease-token" },
      { enabled: true, gatewayProxyUrl: "http://proxy-b.test", gatewayProxyNamespace: "paperclip", gatewayProxyPort: 8443, leaseTokenPath: "/run/delegra-auth/lease-token" },
      { enabled: true, gatewayProxyUrl: "http://proxy-a.test", gatewayProxyNamespace: "other", gatewayProxyPort: 8443, leaseTokenPath: "/run/delegra-auth/lease-token" },
      { enabled: true, gatewayProxyUrl: "http://proxy-a.test", gatewayProxyNamespace: "paperclip", gatewayProxyPort: 9443, leaseTokenPath: "/run/delegra-auth/lease-token" },
      { enabled: true, gatewayProxyUrl: "http://proxy-a.test", gatewayProxyNamespace: "paperclip", gatewayProxyPort: 8443, leaseTokenPath: "/run/other/token" },
    ]) {
      const changed = createEmployeeExpertIsolationBinding({
        environmentId: "env-k8s-1",
        environmentConfig: { ...zeroTrustEnabled, expertZeroTrust: zeroTrustChange },
        provider,
      });
      expect(employeeExpertIsolationBindingsCompatible(ztBinding, changed)).toBe(false);
    }
    // Omitted plugin defaults and explicitly spelled defaults normalize identically.
    const omittedDefaults = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: {
        ...zeroTrustEnabled,
        expertZeroTrust: { enabled: true, gatewayProxyUrl: "  http://proxy-a.test  " },
      },
      provider,
    });
    expect(employeeExpertIsolationBindingsCompatible(ztBinding, omittedDefaults)).toBe(true);
    expect(employeeExpertIsolationContractDigest({
      ...zeroTrustEnabled,
      expertZeroTrust: { enabled: true, gatewayProxyUrl: "http://proxy-a.test" },
    })).toBe(employeeExpertIsolationContractDigest(zeroTrustEnabled));
    // Port must be a positive integer number; a string does not normalize to the default.
    const stringPort = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: {
        ...zeroTrustEnabled,
        expertZeroTrust: { ...zeroTrustEnabled.expertZeroTrust, gatewayProxyPort: "8443" },
      },
      provider,
    });
    expect(employeeExpertIsolationBindingsCompatible(ztBinding, stringPort)).toBe(false);
  });

  it("keeps legacy bindings without a contract digest compatible with a verified current environment", () => {
    const provider = {
      pluginId: "plugin-k8s-1",
      pluginKey: "paperclip.kubernetes-sandbox-provider",
      pluginVersion: "1.0.0",
      manifestDigest: "a".repeat(64),
      driverKey: "kubernetes",
      perTaskIsolation: true as const,
      reusableLeases: false as const,
      supportedMethods: ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease"],
    };
    const oldConfig = {
      provider: "kubernetes",
      backend: "sandbox-cr",
      sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
      runnerLifecycleMode: "per_turn",
      reuseLease: false,
      warmPool: { enabled: false },
      namespacePrefix: "delegra-",
      companySlug: "lab",
      inCluster: true,
      expertZeroTrust: { enabled: false },
      image: "registry.example/expert:old",
    };
    const full = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: oldConfig,
      provider,
    });
    const { isolationContractDigest: _legacyOmitted, ...legacy } = full;
    const legacyBinding = legacy as EmployeeExpertIsolationBinding;
    expect(legacyBinding.isolationContractDigest).toBeUndefined();
    const current = createEmployeeExpertIsolationBinding({
      environmentId: "env-k8s-1",
      environmentConfig: {
        ...oldConfig,
        image: "registry.example/expert:new",
        imageAllowList: ["registry.example/expert:new"],
        workspaceStorageClassName: "fast-ssd",
      },
      provider: {
        ...provider,
        pluginId: "plugin-k8s-2",
        pluginVersion: "2.0.0",
        manifestDigest: "b".repeat(64),
        supportedMethods: [...provider.supportedMethods, "environmentSyncIn"],
      },
    });
    expect(evaluateEmployeeExpertIsolationBindingCompatibility(legacyBinding, current))
      .toMatchObject({ compatible: true, legacy: true });
    expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(legacyBinding, {
      ...oldConfig,
      image: "registry.example/expert:new",
    })).toBe(true);
    expect(employeeExpertIsolationBindingMatchesEnvironmentConfig(legacyBinding, { ...oldConfig, reuseLease: true })).toBe(false);
    expect(employeeExpertIsolationBindingsCompatible(legacyBinding, { ...current, environmentId: "env-k8s-2" })).toBe(false);
    expect(employeeExpertIsolationBindingsCompatible(legacyBinding, null)).toBe(false);
    // Legacy-to-legacy falls back to exact canonical equality.
    expect(employeeExpertIsolationBindingsCompatible(legacyBinding, legacyBinding)).toBe(true);
    expect(employeeExpertIsolationBindingsCompatible(legacyBinding, {
      ...legacyBinding,
      environmentConfigDigest: "f".repeat(64),
    })).toBe(false);
    expect(employeeExpertIsolationContractDigest(oldConfig))
      .toBe(full.isolationContractDigest);
  });

  it("isolates two concurrent DSH sessions from the same employee calling the same expert with zero shared thread, workspace, tool cache, or sandbox claim", async () => {
    const { svc, store } = buildService();

    const [t1, t2] = await Promise.all([
      svc.createTask({
        bearerToken: "tok",
        orgId: "org_01",
        expertId: "exp_fin_01",
        delegationScope: "project:proj_A",
        originSessionRef: "dsh_session_alpha",
        requestId: "req_sess_1",
        taskText: "Session Alpha analysis",
        payloadDigest: "sha256:alpha",
      }),
      svc.createTask({
        bearerToken: "tok",
        orgId: "org_01",
        expertId: "exp_fin_01",
        delegationScope: "project:proj_A",
        originSessionRef: "dsh_session_beta",
        requestId: "req_sess_2",
        taskText: "Session Beta analysis",
        payloadDigest: "sha256:beta",
      }),
    ]);

    expect(t1.body.taskId).not.toBe(t2.body.taskId);

    const [intent1] = await store.listDispatchIntents(t1.body.taskId);
    const [intent2] = await store.listDispatchIntents(t2.body.taskId);
    const ctx1 = intent1!.payload.executionContext as IsolatedEmployeeTaskExecutionContext;
    const ctx2 = intent2!.payload.executionContext as IsolatedEmployeeTaskExecutionContext;

    expect(ctx1.shareAgentChatThread).toBe(false);
    expect(ctx2.shareAgentChatThread).toBe(false);
    expect(ctx1.neverReturnToPool).toBe(true);
    expect(ctx2.neverReturnToPool).toBe(true);

    // Zero cross-session overlap
    expect(ctx1.threadId).not.toBe(ctx2.threadId);
    expect(ctx1.workspaceId).not.toBe(ctx2.workspaceId);
    expect(ctx1.toolCacheNamespace).not.toBe(ctx2.toolCacheNamespace);
    expect(ctx1.sandboxClaimName).not.toBe(ctx2.sandboxClaimName);
  });

  it("reuses the same task context serially on followups while incrementing runGeneration and rejecting stale generations", async () => {
    const { svc } = buildService();
    const created = await svc.createTask({
      bearerToken: "tok",
      orgId: "org_01",
      expertId: "exp_fin_01",
      delegationScope: "project:proj_A",
      requestId: "req_gen_1",
      taskText: "Initial",
      payloadDigest: "sha256:g1",
    });

    const ctxGen1 = buildIsolatedEmployeeTaskExecutionContext({
      taskId: created.body.taskId,
      runGeneration: 1,
    });

    const fu = await svc.createFollowup({
      bearerToken: "tok",
      orgId: "org_01",
      taskId: created.body.taskId,
      requestId: "fu_gen_2",
      taskText: "Follow up question",
      payloadDigest: "sha256:g2",
    });
    expect(fu.body.runGeneration).toBe(2);

    const ctxGen2 = buildIsolatedEmployeeTaskExecutionContext({
      taskId: created.body.taskId,
      runGeneration: fu.body.runGeneration,
    });
    expect(ctxGen2.threadId).toBe(ctxGen1.threadId);
    expect(ctxGen2.workspaceId).toBe(ctxGen1.workspaceId);
    expect(ctxGen2.sandboxClaimName).not.toBe(ctxGen1.sandboxClaimName);

    // Stale generation 1 callback rejected by generation fence
    expect(() => assertRunGenerationFence(2, 1)).toThrow(/Stale runGeneration/);
    expect(() =>
      svc.publishTaskResult({
        taskId: created.body.taskId,
        runId: "run_stale_1",
        runGeneration: 1,
        status: "completed",
        result: { answer: "stale" },
      }),
    ).toThrow(/Stale runGeneration/);
  });

  it("rejects unauthorized reuseRefs before task creation and imports authorized reuseRefs as frozen read-only snapshots", async () => {
    const { svc, store } = buildService();

    // Unauthorized reuseRef rejected fail-closed with zero task created
    await expect(
      svc.createTask({
        bearerToken: "tok",
        orgId: "org_01",
        expertId: "exp_fin_01",
        delegationScope: "project:proj_A",
        requestId: "req_bad_ref",
        taskText: "Use secret doc",
        payloadDigest: "sha256:badref",
        reuseRefs: ["ref_secret_other_team"],
      }),
    ).rejects.toMatchObject({ code: "EXPERT_CALL_FORBIDDEN", status: 403 });
    expect(await store.listAllTasks()).toHaveLength(0);

    // Authorized reuseRef imported as frozen read-only snapshot with attribution
    const ok = await svc.createTask({
      bearerToken: "tok",
      orgId: "org_01",
      expertId: "exp_fin_01",
      delegationScope: "project:proj_A",
      requestId: "req_good_ref",
      taskText: "Summarize Q4 doc",
      payloadDigest: "sha256:goodref",
      reuseRefs: ["ref_doc_allowed"],
    });
    expect(ok.httpStatus).toBe(201);
    const [intent] = await store.listDispatchIntents(ok.body.taskId);
    const snapshots = intent!.payload.reuseRefSnapshots as ReadOnlyReuseRefSnapshot[];
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toEqual({
      refId: "ref_doc_allowed",
      readOnly: true,
      sourceAttribution: "doc:Q4-Finance-Summary",
      contentSnapshot: "Q4 revenue grew 18% YoY.",
    });
    expect(Object.isFrozen(snapshots[0])).toBe(true);
  });

  it("fails closed with 503 EXPERT_ISOLATION_UNVERIFIED and creates zero tasks when runner isolation cannot be verified", async () => {
    const { svc, store } = buildService({ isolationVerified: false });

    await expect(
      svc.createTask({
        bearerToken: "tok",
        orgId: "org_01",
        expertId: "exp_fin_01",
        delegationScope: "project:proj_A",
        requestId: "req_unverified",
        taskText: "Should not run",
        payloadDigest: "sha256:unv",
      }),
    ).rejects.toMatchObject({ code: "EXPERT_ISOLATION_UNVERIFIED", status: 503 });

    expect(await store.listAllTasks()).toHaveLength(0);
    expect(await store.listDispatchIntents()).toHaveLength(0);

    expect(await createRuntimeIsolationProbe({ env: {} })({ orgId: "org_01", expertId: "exp_fin_01" })).toBe(false);
    expect(await createRuntimeIsolationProbe({ env: { DELEGRA_EXPERT_ISOLATION_VERIFIED: "true" } })({ orgId: "org_01", expertId: "exp_fin_01" })).toBe(false);
    expect(await createRuntimeIsolationProbe({
      env: { DELEGRA_EXPERT_ISOLATION_VERIFIED: "true" },
      isKubernetesSandboxIsolationActive: async () => true,
    })({ orgId: "org_01", expertId: "exp_fin_01" })).toBe(true);
    expect(await createRuntimeIsolationProbe({
      env: { DELEGRA_EXPERT_ISOLATION_VERIFIED: "true" },
      isKubernetesSandboxIsolationActive: () => false,
    })({ orgId: "org_01", expertId: "exp_fin_01" })).toBe(false);
    expect(await createRuntimeIsolationProbe({ env: { DELEGRA_EXPERT_ISOLATION_VERIFIED: "false" } })({ orgId: "org_01", expertId: "exp_fin_01" })).toBe(false);
  });

  it("verifies per-task isolation from the selected environment and live Kubernetes provider contract", () => {
    const environment = {
      provider: "kubernetes",
      backend: "sandbox-cr",
      runnerLifecycleMode: "per_turn",
      reuseLease: false,
      sandboxApiVersion: "agents.x-k8s.io/v1alpha1",
      warmPool: { enabled: false },
      expertZeroTrust: { enabled: true },
    };
    expect(isVerifiedKubernetesEmployeeExpertEnvironment(environment)).toBe(true);
    expect(isVerifiedKubernetesEmployeeExpertEnvironment({ ...environment, runnerLifecycleMode: "warm" })).toBe(false);
    expect(isVerifiedKubernetesEmployeeExpertEnvironment({ ...environment, reuseLease: true })).toBe(false);
    expect(isVerifiedKubernetesEmployeeExpertEnvironment({ ...environment, warmPool: { enabled: true } })).toBe(false);
    // Zero-trust is an optional switch; isolation stays verified when it is off or absent.
    expect(isVerifiedKubernetesEmployeeExpertEnvironment({ ...environment, expertZeroTrust: { enabled: false } })).toBe(true);
    expect(isVerifiedKubernetesEmployeeExpertEnvironment({ ...environment, expertZeroTrust: undefined })).toBe(true);
    expect(isVerifiedKubernetesEmployeeExpertEnvironment({ ...environment, warmPool: { enabled: true }, expertZeroTrust: { enabled: false } })).toBe(false);

    const provider = {
      pluginKey: "paperclip.kubernetes-sandbox-provider",
      perTaskIsolation: true,
      reusableLeases: false,
      supportedMethods: ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease"],
    };
    expect(isVerifiedKubernetesPerTaskIsolationProvider(provider)).toBe(true);
    expect(isVerifiedKubernetesPerTaskIsolationProvider({ ...provider, reusableLeases: true })).toBe(false);
    expect(isVerifiedKubernetesPerTaskIsolationProvider({ ...provider, supportedMethods: ["environmentAcquireLease"] })).toBe(false);
  });

  it("matches heartbeat environment overrides for forced Kubernetes and managed sandbox modes", () => {
    const defaults = {
      agentDefaultEnvironmentId: "agent-environment",
      instanceDefaultEnvironmentId: "instance-environment",
      localEnvironmentId: "local-environment",
      managedSandboxOnly: false,
      managedSandboxEnvironmentId: null,
      kubernetesEnvironmentId: "forced-kubernetes-environment",
    };
    expect(resolveEmployeeExpertIsolationEnvironmentId({ ...defaults, executionMode: "kubernetes" }))
      .toBe("forced-kubernetes-environment");
    expect(resolveEmployeeExpertIsolationEnvironmentId({ ...defaults, executionMode: "any" }))
      .toBe("agent-environment");
    expect(resolveEmployeeExpertIsolationEnvironmentId({
      ...defaults,
      agentDefaultEnvironmentId: "local-environment",
      managedSandboxOnly: true,
      managedSandboxEnvironmentId: "managed-sandbox-environment",
      executionMode: "any",
    })).toBe("managed-sandbox-environment");
    expect(resolveEmployeeExpertIsolationEnvironmentId({
      ...defaults,
      executionMode: "kubernetes",
      kubernetesEnvironmentId: null,
    })).toBeNull();
  });
});

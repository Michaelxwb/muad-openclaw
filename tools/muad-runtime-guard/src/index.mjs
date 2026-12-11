import path from "node:path";
import { createBrowserLeaseHooks } from "./browser-hooks.mjs";
import { SharedBrowserLeaseManager } from "./browser-lease.mjs";
import { createBindCommand } from "./bind-command.mjs";
import { BindingClient, BindingClientError } from "./binding-client.mjs";
import { parseGuardConfig } from "./config.mjs";
import { createCrossUserGuard } from "./cross-user-guard.mjs";
import { createHealthHandler, latestGuardConfig } from "./health.mjs";
import { SkillPreflightContext } from "./skill-preflight-context.mjs";
import { createLongTaskPreflight } from "./long-task-preflight.mjs";
import { createLongTaskToolFactory } from "./long-task-tool.mjs";
import { explicitSkillName } from "./skill-hooks.mjs";
import { createLongTaskHooks } from "./long-task-hooks.mjs";
import { LongTaskManager } from "./long-task-manager.mjs";
import {
  LONG_TASK_CANCEL_CAPABILITY_VERSION,
  LONG_TASK_CANCEL_METHOD,
  LONG_TASK_CANCEL_SCOPE,
  createLongTaskCancelHandler,
  installCancelCapability,
  loadNativeCancelRuntime,
  newWorkerInstanceId,
} from "./long-task-cancel-rpc.mjs";
import { createLongTaskRunController } from "./long-task-run-controller.mjs";
import {
  SESSION_CANCEL_CAPABILITY_VERSION,
  SESSION_CANCEL_LOG,
  SESSION_CANCEL_METHOD,
  SESSION_CANCEL_SCOPE,
  SESSION_PREVIEW_METHOD,
  createSessionCancelHandler,
  createSessionPreviewHandler,
  installSessionCancelCapability,
} from "./session-cancel-rpc.mjs";
import { LongTaskStateClient, LongTaskStateClientError } from "./long-task-state-client.mjs";
import { createMainBindingReply } from "./main-binding-reply.mjs";
import { createModelConfigDispatch } from "./model-config-reply.mjs";
import { registerOpenAIThinkingCompat } from "./openai-thinking-compat.mjs";
import { createRouteVerifier } from "./route-verifier.mjs";
import { createSkillAuditHooks } from "./skill-audit-hooks.mjs";
import { SkillAuditClient, SkillAuditClientError } from "./skill-audit-client.mjs";
import { createSkillLeaseHooks } from "./skill-hooks.mjs";
import { createSkillOutputHooks } from "./skill-output-hooks.mjs";
import { createSkillProgressHooks } from "./skill-progress-hooks.mjs";
import { createSkillTraceHooks, installSkillTraceCleanup } from "./skill-trace.mjs";
import { SkillTraceClient, SkillTraceClientError } from "./skill-trace-client.mjs";
import { installSkillTraceExecutions } from "./skill-trace-executions.mjs";
import { SharedSkillLeaseManager } from "./skill-lease.mjs";
import { SkillProgressManager } from "./skill-progress-manager.mjs";
import {
  createAgentFilesPolicy,
  createBrowserProfilePolicy,
  createMainDenyPolicy,
} from "./tool-policies.mjs";

const plugin = {
  id: "muad-runtime-guard",
  name: "Muad Runtime Guard",
  description: "Enforces Muad multi-user runtime bindings and trusted execution boundaries.",
  register(api) {
    const config = parseGuardConfig(api.pluginConfig);
    registerOpenAIThinkingCompat(api);
    const leaseManager = installBrowserLease(config.maxBrowserConcurrency);
    const skillLeaseManager = installSkillLease(config.maxSkillConcurrency);
    const skillProgressManager = installSkillProgressManager(
      globalThis,
      (message) => api.logger?.warn?.(message),
    );
    const skillProgressHooks = createSkillProgressHooks({
      manager: skillProgressManager,
      log: (message) => api.logger?.warn?.(message),
    });
    const skillTraceExecutions = installSkillTraceExecutions(globalThis);
    // Created below (it needs the long-task manager); resolve_exec_env only
    // runs after registration, so the indirection is safe.
    let skillAuditHooks;
    const skillTraceHooks = createSkillTraceHooks({
      getConfig: () => latestGuardConfig(config),
      executions: skillTraceExecutions,
      client: createSkillTraceClient(config),
      trustedSender: skillProgressHooks.trustedSender,
      matchExec: (event, ctx) => skillAuditHooks?.matchExec?.(event, ctx),
      log: (message) => api.logger?.warn?.(message),
    });
    installSkillTraceCleanup(globalThis, { log: (message) => api.logger?.warn?.(message) });
    const longTaskManager = installLongTaskManager(
      config.maxLongTaskConcurrency,
      globalThis,
      (message) => api.logger?.warn?.(message),
      skillProgressManager,
      (task) => releaseLongTaskResources(task, skillLeaseManager, leaseManager),
    );
    // 内部取消 RPC：仅 operator.write 控制面入口；能力以异步加载的原生运行环境为准，
    // 未就绪时明确不可用（绝不注册为模型工具）。
    const cancelCapability = installCancelCapability(globalThis, { available: false, version: 0 });
    void wireLongTaskCancelRuntime({ api, manager: longTaskManager, capability: cancelCapability });
    api.registerGatewayMethod(LONG_TASK_CANCEL_METHOD, createLongTaskCancelHandler({
      manager: longTaskManager,
      capability: cancelCapability,
      log: (message) => api.logger?.warn?.(message),
    }), { scope: LONG_TASK_CANCEL_SCOPE });
    // 会话终止 RPC：同样只走 operator.write 控制面；能力以原生 abort/drain 是否
    // 加载成功为准，绝不注册为模型工具。
    const sessionCancelCapability = installSessionCancelCapability(globalThis, {
      available: false, version: 0, reason: "native_unavailable",
    });
    const sessionCancelRuntime = { native: null };
    const sessionCancelLog = (message) => api.logger?.warn?.(message);
    void wireSessionCancelRuntime({
      api, capability: sessionCancelCapability, runtime: sessionCancelRuntime,
    });
    const sessionCancelOptions = {
      getConfig: () => latestGuardConfig(config),
      capability: sessionCancelCapability,
      runtime: sessionCancelRuntime,
      progress: skillProgressManager,
      log: sessionCancelLog,
    };
    api.registerGatewayMethod(
      SESSION_PREVIEW_METHOD,
      createSessionPreviewHandler(sessionCancelOptions),
      { scope: SESSION_CANCEL_SCOPE },
    );
    api.registerGatewayMethod(
      SESSION_CANCEL_METHOD,
      createSessionCancelHandler(sessionCancelOptions),
      { scope: SESSION_CANCEL_SCOPE },
    );
    installLongTaskStatePush(longTaskManager, config, api);
    registerMainBindingReply(api, config);
    registerModelConfigDispatch(api, config);
    registerToolPolicies(api, config);
    registerBrowserLeaseHooks(api, config, leaseManager);
    registerSkillLeaseHooks(api, config, skillLeaseManager, longTaskManager);
    const longTaskHooks = registerLongTaskHooks(api, () => latestGuardConfig(config), longTaskManager);
    registerSkillOutputHooks(api, longTaskManager, skillProgressManager);
    registerSkillProgressHooks(api, skillProgressHooks);
    registerSkillTraceHooks(api, skillTraceHooks);
    registerCrossUserGuard(api, config);
    skillAuditHooks = createSkillAuditHooks({
      config,
      getConfig: () => latestGuardConfig(config),
      manager: longTaskManager,
      client: createSkillAuditClient(config),
      executions: skillTraceExecutions,
      onSkillActivated: skillProgressHooks.activate,
      log: (message) => api.logger?.warn?.(message),
    });
    registerSkillAuditHooks(api, skillAuditHooks);
    api.on("after_tool_call", longTaskHooks.afterToolCall, { priority: 900, timeoutMs: 1_000 });
    registerExecFailureLog(api);
    registerReloadPolicy(api);
    const client = createBindingClient(config);
    api.registerCommand(createBindCommand({
      client,
      mainAgentId: config.mainAgentId,
      onRejected: ({ code, reason }) => api.logger?.warn?.(
        `[muad-runtime-guard] bind rejected code=${code} reason=${reason}`,
      ),
    }));
    api.registerGatewayMethod("muad.runtime.health", createHealthHandler(config), {
      scope: "operator.read",
    });
    api.registerGatewayMethod("muad.runtime.verify-routes", createRouteVerifier(api), {
      scope: "operator.read",
    });
  },
};

function registerExecFailureLog(api) {
  // exec 子进程（skill 脚本 → session-manager CLI）的 stderr 不进 openclaw 日志，
  // 这里在 exec 失败时把 stderr 转发到 openclaw 日志，便于排查 session-manager 登录失败。
  api.on("after_tool_call", (event) => {
    if (event?.toolName !== "exec" && event?.toolName !== "bash") return;
    const error = event?.error;
    if (!error) return;
    const message = typeof error === "string"
      ? error
      : (typeof error === "object" && error !== null
        ? (error.stderr || error.message || error.output || "")
        : String(error));
    if (!message) return;
    api.logger?.warn?.(`[muad-runtime-guard][exec-failed] tool=${event.toolName} ${String(message).slice(0, 2000)}`);
  }, { priority: 900, timeoutMs: 1_000 });
}

function registerReloadPolicy(api) {
  api.registerReload?.({
    noopPrefixes: ["plugins.entries.muad-runtime-guard.config.generation"],
  });
}

function registerMainBindingReply(api, config) {
  api.on(
    "before_agent_reply",
    createMainBindingReply({ mainAgentId: config.mainAgentId }),
    { priority: -1000, timeoutMs: 1_000 },
  );
}

function registerModelConfigDispatch(api, config) {
  api.on(
    "before_dispatch",
    createModelConfigDispatch({
      mainAgentId: config.mainAgentId,
      config: api.config,
      onInvalid: ({ agentId, reason }) => api.logger?.warn?.(
        `[muad-runtime-guard] model config unavailable agent=${agentId || "unknown"} reason=${reason}`,
      ),
    }),
    { priority: -1000, timeoutMs: 1_000 },
  );
}

function registerToolPolicies(api, config) {
  const report = ({ agentId, reason }) => api.logger?.warn?.(
    `[muad-runtime-guard] browser policy denied agent=${agentId || "unknown"} reason=${reason}`,
  );
  api.registerTrustedToolPolicy(createBrowserProfilePolicy({ config, onViolation: report }));
  api.registerTrustedToolPolicy(createMainDenyPolicy(config));
  api.registerTrustedToolPolicy(createAgentFilesPolicy({
    config,
    resolvePaths: createAgentPathResolver(api),
  }));
}

function registerBrowserLeaseHooks(api, config, leaseManager) {
  const hooks = createBrowserLeaseHooks({
    config,
    leaseManager,
    log: (message) => api.logger?.warn?.(`[muad-runtime-guard]${message}`),
  });
  api.on("before_tool_call", hooks.before, { priority: -1000, timeoutMs: 35_000 });
  api.on("after_tool_call", hooks.after, { priority: 1000, timeoutMs: 1_000 });
}

function registerSkillLeaseHooks(api, config, leaseManager, manager) {
  const hooks = createSkillLeaseHooks({
    config,
    leaseManager,
    log: (message) => api.logger?.warn?.(`[muad-runtime-guard]${message}`),
  });
  api.on("before_agent_run", (event, ctx) => skillLeaseBefore(hooks, config, manager, event, ctx),
    { priority: -1000, timeoutMs: 35_000 });
  api.on("agent_end", hooks.end, { priority: 1000, timeoutMs: 1_000 });
}

function skillLeaseBefore(hooks, config, manager, event, ctx) {
  const isBackground = String(ctx?.sessionKey ?? "").includes(":longtask:");
  if (isBackground) {
    const task = manager.snapshot().pools.flatMap(pool => pool.tasks).find(item =>
      item.agentId === ctx?.agentId && item.sessionKey === ctx?.sessionKey && item.status === "running");
    if (!task) return { outcome: "block", reason: "background task identity unavailable",
      message: "No trusted running task for this background session.", category: "skill_concurrency" };
    return hooks.before({ ...event, prompt: `/skill:${task.skillName}` }, ctx);
  }
  const name = explicitSkillName(event?.prompt);
  if (latestGuardConfig(config).longTaskSkillGrants.some(grant =>
    grant.agentId === ctx?.agentId && grant.name === name)) return { outcome: "pass" };
  return hooks.before(event, ctx);
}

function registerLongTaskHooks(api, getConfig, manager) {
  const { ledger, turns } = installSkillPreflightState();
  const log = message => api.logger?.warn?.(message);
  const hooks = createLongTaskHooks({ getConfig, ledger, turns, log,
    resolveDefaultCwd: (ctx) => resolveWorkspace(api, ctx?.agentId),
    resolveTaskStatus: (taskId) => manager.taskStatus(taskId) });
  const preflight = createLongTaskPreflight({ ledger, getConfig, getTurnContext: hooks.getTurnContext });
  api.registerTool(createLongTaskToolFactory({ preflight, manager, getConfig, log }), { name: "muad_submit_long_task" });
  api.on("before_dispatch", hooks.beforeDispatch, { priority: -1100, timeoutMs: 1_000 });
  api.on("before_agent_run", hooks.beforeAgentRun, { priority: -900, timeoutMs: 1_000 });
  api.on("before_tool_call", hooks.beforeToolCall, { priority: -900, timeoutMs: 1_000 });
  api.on("before_agent_finalize", hooks.beforeAgentFinalize, { priority: -900, timeoutMs: 1_000 });
  api.on("reply_payload_sending", hooks.replyPayloadSending, { priority: -900, timeoutMs: 1_000 });
  api.on("agent_end", hooks.agentEnd, { priority: 900, timeoutMs: 1_000 });
  return hooks;
}

function installSkillPreflightState(globals = globalThis) {
  const key = Symbol.for("muad.skill.preflight");
  const current = globals[key];
  if (current?.turns instanceof Map && typeof current?.ledger?.recordRead === "function" &&
      typeof current.ledger.check === "function" && typeof current.ledger.clearTurn === "function") return current;
  const state = { ledger: new SkillPreflightContext(), turns: new Map() };
  globals[key] = state;
  return state;
}

function registerSkillOutputHooks(api, manager, progressManager) {
  const hooks = createSkillOutputHooks({
    manager,
    progressManager,
    resolveWorkspace: (agentId) => resolveWorkspace(api, agentId),
    log: (message) => api.logger?.warn?.(message),
  });
  api.on("resolve_exec_env", hooks.resolveExecEnv, { priority: -800, timeoutMs: 1_000 });
}

function registerSkillProgressHooks(api, hooks) {
  api.on("resolve_exec_env", hooks.resolveExecEnv, { priority: -790, timeoutMs: 1_000 });
  api.on("before_agent_run", hooks.beforeAgentRun, { priority: -80, timeoutMs: 1_000 });
  // agent_end 收尾要等在途进度投递 settle（finishTimeoutMs 默认 1s）：hook 上限
  // 必须高于它，否则每次 turn 尾部有消息在途都会打 handler timed out 警告。
  api.on("agent_end", hooks.agentEnd, { priority: 850, timeoutMs: 5_000 });
}

function registerSkillTraceHooks(api, hooks) {
  api.on("resolve_exec_env", hooks.resolveExecEnv, { priority: -780, timeoutMs: 1_000 });
  api.on("after_tool_call", hooks.afterToolCall, { priority: 950, timeoutMs: 1_000 });
}

function registerCrossUserGuard(api, config) {
  const hooks = createCrossUserGuard({
    config,
    log: (message) => api.logger?.warn?.(`[muad-runtime-guard]${message}`),
  });
  api.on("before_tool_call", hooks.beforeToolCall, { priority: -950, timeoutMs: 1_000 });
  api.on("reply_payload_sending", hooks.replyPayloadSending, { priority: -850, timeoutMs: 1_000 });
}

function registerSkillAuditHooks(api, hooks) {
  api.on("before_dispatch", hooks.beforeDispatch, { priority: -100, timeoutMs: 1_000 });
  api.on("before_agent_run", hooks.beforeAgentRun, { priority: -100, timeoutMs: 1_000 });
  api.on("before_tool_call", hooks.beforeToolCall, { priority: -100, timeoutMs: 1_000 });
  api.on("agent_end", hooks.agentEnd, { priority: 900, timeoutMs: 1_000 });
}

function resolveWorkspace(api, agentId) {
  try {
    const workspace = api.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId);
    if (typeof workspace !== "string" || !path.isAbsolute(workspace)) return "";
    return path.resolve(workspace);
  } catch {
    return "";
  }
}

export function installBrowserLease(limit, globals = globalThis) {
  const symbol = Symbol.for("muad.browser.lease");
  const existing = globals[symbol];
  if (existing?.shared === true && existing.closed !== true && existing.limit === limit) return existing;
  existing?.close?.();
  const manager = new SharedBrowserLeaseManager({ limit });
  globals[symbol] = manager;
  return manager;
}

// 长任务终态资源清理：只按目标任务的后台会话身份释放本进程持有的 shared
// Skill/browser 租约；队列可能由后台执行进程持有，未持有时为 no-op 且可重复调用。
async function releaseLongTaskResources(task, skillLeases, browserLeases) {
  await skillLeases?.releaseSession?.(task?.sessionKey);
  await browserLeases?.releaseSession?.(task?.sessionKey);
}

// 取消链装配：原生运行环境加载成功后注入共享 manager 的运行控制器并上报能力；
// 失败时明确不可用（不危险兜底），能力状态由 health 只读上报。
async function wireLongTaskCancelRuntime({ api, manager, capability }) {
  const runtime = await loadNativeCancelRuntime();
  if (!runtime.available) {
    Object.assign(capability, { available: false, version: 0, reason: runtime.reason });
    api.logger?.warn?.(`[muad-runtime-guard][longtask-cancel] native runtime unavailable reason=${runtime.reason}`);
    return;
  }
  const controller = createLongTaskRunController({
    native: runtime.native,
    workerId: newWorkerInstanceId(),
    log: (message) => api.logger?.warn?.(message),
  });
  manager.attachRunController?.(controller);
  Object.assign(capability, { available: true, version: LONG_TASK_CANCEL_CAPABILITY_VERSION, reason: "" });
}

// 会话终止链装配：原生 abort/drain 加载成功后注入运行时并上报能力（version=1）；
// 失败时能力明确不可用并记录稳定 reason，不危险兜底。
async function wireSessionCancelRuntime({ api, capability, runtime }) {
  const loaded = await loadNativeCancelRuntime();
  if (!loaded.available) {
    Object.assign(capability, { available: false, version: 0, reason: loaded.reason });
    api.logger?.warn?.(`${SESSION_CANCEL_LOG} native runtime unavailable reason=${loaded.reason}`);
    return;
  }
  runtime.native = loaded.native;
  Object.assign(capability, {
    available: true, version: SESSION_CANCEL_CAPABILITY_VERSION, reason: "",
  });
}

export function installLongTaskManager(
  limit,
  globals = globalThis,
  log = () => {},
  progressManager = undefined,
  releaseTaskResources = undefined,
) {
  const symbol = Symbol.for("muad.longtask.manager");
  const existing = globals[symbol];
  if (existing?.shared === true && existing.closed !== true) {
    existing.updateLimit?.(limit);
    existing.updateProgressManager?.(progressManager);
    return existing;
  }
  existing?.close?.();
  const manager = new LongTaskManager({ limit, log, progressManager, releaseTaskResources });
  globals[symbol] = manager;
  return manager;
}

export function installSkillProgressManager(globals = globalThis, log = () => {}, options = {}) {
  const symbol = Symbol.for("muad.skill.progress.manager");
  const existing = globals[symbol];
  if (existing?.shared === true && existing.closed !== true) return existing;
  existing?.close?.();
  const manager = new SkillProgressManager({ ...options, log });
  globals[symbol] = manager;
  return manager;
}

export function installLongTaskStatePush(longTaskManager, config, api) {
  if (!longTaskManager?.subscribe) return;
  longTaskManager.subscribe(createLongTaskStatePushTrigger(
    createLongTaskStateClient(config),
    (message) => api.logger?.warn?.(`[muad-runtime-guard]${message}`),
  ));
}

export function createLongTaskStatePushTrigger(client, log = () => {}) {
  // 串行化 push：每次快照接在上一个 push 之后，保证 console 收到的顺序与状态变更
  // 顺序一致，避免两个快速状态变更的 push 乱序完成、旧快照覆盖新快照的计数。
  // catch 吞掉错误，chain 不会变 rejected，后续 push 照常排队执行。
  let chain = Promise.resolve();
  return (snapshot) => {
    if (!client || typeof client.push !== "function") return;
    chain = chain
      .then(() => client.push(snapshot))
      .then(() => log(`[longtask-push] pushed ${countTasks(snapshot)} task(s)`))
      .catch((error) => {
        const code = error?.code ?? "unknown";
        const retryable = error?.retryable === true;
        log(`[longtask-push] snapshot push failed code=${code} retryable=${retryable}`);
      });
  };
}

function createLongTaskStateClient(config) {
  if (!config.valid) {
    return { push: async () => { throw new LongTaskStateClientError("service_unavailable", true); } };
  }
  return new LongTaskStateClient({
    baseURL: config.consoleInternalURL,
    tokenFile: config.serviceTokenFile,
  });
}

function countTasks(snapshot) {
  if (!Array.isArray(snapshot?.pools)) return 0;
  return snapshot.pools.reduce((sum, pool) => sum + (Array.isArray(pool?.tasks) ? pool.tasks.length : 0), 0);
}

export function installSkillLease(limit, globals = globalThis) {
  const symbol = Symbol.for("muad.skill.lease");
  const existing = globals[symbol];
  if (existing?.shared === true && existing.closed !== true && existing.limit === limit) return existing;
  existing?.close?.();
  const manager = new SharedSkillLeaseManager({ limit });
  globals[symbol] = manager;
  return manager;
}

export function createAgentPathResolver(api) {
  return (agentId) => {
    try {
      const workspace = api.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId);
      const agentDir = api.runtime.agent.resolveAgentDir(api.config, agentId);
      if (!path.isAbsolute(workspace) || !path.isAbsolute(agentDir)) return null;
      return {
        workspace: path.resolve(workspace),
        agentDir: path.resolve(agentDir),
        sessionStore: path.resolve(path.dirname(agentDir), "session-store"),
        outputs: path.resolve(workspace, "skill-outputs"),
      };
    } catch {
      return null;
    }
  };
}

function createBindingClient(config) {
  if (!config.valid) {
    return { activate: async () => { throw new BindingClientError("service_unavailable", true); } };
  }
  return new BindingClient({
    baseURL: config.consoleInternalURL,
    tokenFile: config.serviceTokenFile,
  });
}

function createSkillAuditClient(config) {
  if (!config.valid) {
    return { report: async () => { throw new SkillAuditClientError("service_unavailable", true); } };
  }
  return new SkillAuditClient({
    baseURL: config.consoleInternalURL,
    tokenFile: config.serviceTokenFile,
  });
}

function createSkillTraceClient(config) {
  if (!config.valid) {
    return { report: async () => { throw new SkillTraceClientError("service_unavailable", true); } };
  }
  return new SkillTraceClient({
    baseURL: config.consoleInternalURL,
    tokenFile: config.serviceTokenFile,
  });
}

export default plugin;

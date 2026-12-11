import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  IMAGE_CHANNEL_PLUGIN_SPECS,
  MUAD_RUNTIME_PLUGIN_SPECS,
  pluginIds,
  pluginRoots,
} from "./image-plugin-paths.mjs";
import { validateRuntimeConfig } from "./runtime-config-schema.mjs";
import { mergeStartupContext, normalizeChannel } from "./startup-context.mjs";

const REQUIRED_PROFILE_TOOLS = ["browser", "session_get_state", "muad_submit_long_task"];
const DEPRECATED_RUNTIME_PLUGINS = new Set(["muad-run-skill"]);
const DEPRECATED_RUNTIME_PLUGIN_ROOTS = new Set(["/opt/muad/muad-run-skill"]);
const DEPRECATED_PROFILE_TOOLS = new Set(["muad_run_skill", "muad_use_skill"]);

export function renderOpenClawConfig(runtime, baseline = {}) {
  validateRuntimeConfig(runtime);
  const output = stripComments(cloneRecord(baseline));
  const thinkingByProvider = providerThinkingMap(runtime);
  renderChannels(output, runtime);
  renderSession(output, runtime);
  renderAgents(output, runtime, thinkingByProvider);
  renderBindings(output, runtime);
  renderBrowser(output, runtime);
  renderProviders(output, runtime, thinkingByProvider);
  renderGlobalToolProfile(output);
  renderSkills(output, runtime);
  renderPlugins(output, runtime);
  return sortValue(output);
}

// providerThinkingMap 建立 provider id → thinking 档位映射：renderAgents 依据
// agent 引用的 model（providerId/modelName）把 thinking 写到该 agent 的
// thinkingDefault。空值回落 off（renderer 统一兜底，避免输出非法档位）。
function providerThinkingMap(runtime) {
  const map = {};
  for (const provider of Array.isArray(runtime.providers) ? runtime.providers : []) {
    const thinking = textValue(provider?.thinking);
    map[textValue(provider?.id)] = THINKING_LEVELS.has(thinking) ? thinking : "off";
  }
  return map;
}

function renderGlobalToolProfile(output) {
  const tools = isRecord(output.tools) ? output.tools : {};
  const current = Array.isArray(tools.alsoAllow) ? tools.alsoAllow : [];
  output.tools = {
    ...tools,
    alsoAllow: uniqueSorted([
      ...current.filter((tool) => !DEPRECATED_PROFILE_TOOLS.has(tool)),
      ...REQUIRED_PROFILE_TOOLS,
    ]),
  };
}

function renderChannels(output, runtime) {
  const configs = {};
  for (const [channel, config] of Object.entries(runtime.channels.configs)) {
    configs[normalizeChannel(channel)] = config;
  }
  mergeStartupContext(output, {
    channels: runtime.channels.enabled.map(normalizeChannel),
    channelConfigs: configs,
    gatewayToken: "",
  });
}

export function canonicalStringify(value, indentation = 0) {
  return JSON.stringify(sortValue(value), null, indentation);
}

export function canonicalHash(value) {
  return `sha256:${createHash("sha256").update(canonicalStringify(value)).digest("hex")}`;
}

export function writeAgentGuidance(runtime) {
  for (const agent of runtime.agents) {
    const file = agent.id === "main" ? `${agent.workspace}/BOOTSTRAP.md` : `${agent.workspace}/AGENTS.md`;
    if (agent.id === "main") {
      // Only overwrite BOOTSTRAP.md when the admin explicitly configured main
      // guidance; the default keeps the legacy write-if-missing semantics so a
      // manually maintained BOOTSTRAP.md is never silently replaced.
      if (runtime?.guidance?.main?.trim()) {
        upsertGuidanceFile(file, mainGuidance(runtime));
      } else {
        writeGuidanceWhenMissing(file, DEFAULT_MAIN_GUIDANCE);
      }
      continue;
    }
    upsertUserGuidance(file, runtime, agent);
  }
}

function writeGuidanceWhenMissing(file, content) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { mode: 0o600 });
}

// upsertGuidanceFile writes a whole-file guidance (e.g. the main agent's
// BOOTSTRAP.md) when missing or when the configured content changed.
function upsertGuidanceFile(file, content) {
  if (!existsSync(file)) {
    writeGuidanceWhenMissing(file, content);
    return;
  }
  const current = readFileSync(file, "utf8");
  if (current !== content) writeFileSync(file, content, { mode: 0o600 });
}

function upsertUserGuidance(file, runtime, agent) {
  if (!existsSync(file)) {
    writeGuidanceWhenMissing(file, userGuidance(runtime, agent));
    return;
  }
  const current = readFileSync(file, "utf8");
  const withLegacyRemoved = removeLegacySkillGuidance(removeLegacyMemoryGuidance(current));
  const next = applyUserGuidanceBlocks(withLegacyRemoved, userGuidanceBlocks(runtime, agent));
  if (next !== current) writeFileSync(file, next, { mode: 0o600 });
}

function removeLegacyMemoryGuidance(content) {
  if (content.includes(MEMORY_GUIDANCE_START)) return content;
  const start = content.indexOf("# Shared memory boundary");
  if (start < 0) return content;
  const end = content.indexOf(SKILL_GUIDANCE_START, start);
  if (end < 0) return content;
  return `${content.slice(0, start)}${content.slice(end)}`;
}

function removeLegacySkillGuidance(content) {
  return content.replace(DEPRECATED_SKILL_GUIDANCE, "");
}

// userGuidanceBlocks 是 AGENTS.md 的规范块列表，顺序即文件内的规范顺序：
// global → memory → skill → user。memory/skill 恒 present（内容回落内置默认），
// global/user 为可选块（内容 trim 后为空 → present:false，块被省略或移除）。
function userGuidanceBlocks(runtime, agent) {
  return [
    {
      start: GLOBAL_PROMPT_START, end: GLOBAL_PROMPT_END,
      inner: textValue(runtime?.guidance?.globalPrompt),
      present: Boolean(textValue(runtime?.guidance?.globalPrompt)),
    },
    {
      start: MEMORY_GUIDANCE_START, end: MEMORY_GUIDANCE_END,
      inner: memoryGuidanceInner(runtime), present: true,
    },
    {
      start: SKILL_GUIDANCE_START, end: SKILL_GUIDANCE_END,
      inner: skillGuidanceInner(runtime), present: true,
    },
    {
      start: USER_PROMPT_START, end: USER_PROMPT_END,
      inner: textValue(agent?.prompt), present: Boolean(textValue(agent?.prompt)),
    },
  ];
}

// applyUserGuidanceBlocks 把每个规范块按四种情况收敛：
//   标记存在 + present   → 原位替换 inner（块文本不变则字节不变）
//   标记存在 + !present  → 移除整块（只删 [start, end] 标记区间，不碰手动内容）
//   标记缺失 + present   → 插入到其后第一个已存在的规范块之前；无则末尾追加
//   标记缺失 + !present  → 不动
function applyUserGuidanceBlocks(content, blocks) {
  let next = content;
  for (let i = 0; i < blocks.length; i++) {
    next = applyUserGuidanceBlock(next, blocks[i], blocks.slice(i + 1));
  }
  return next;
}

function applyUserGuidanceBlock(content, block, laterBlocks) {
  const start = content.indexOf(block.start);
  const end = content.indexOf(block.end);
  if (start >= 0 && end >= start) {
    if (!block.present) {
      const suffix = end + block.end.length;
      return `${content.slice(0, start)}${content.slice(suffix)}`;
    }
    const suffix = end + block.end.length;
    return `${content.slice(0, start)}${blockText(block)}${content.slice(suffix)}`;
  }
  if (!block.present) return content;
  return insertUserGuidanceBlock(content, block, laterBlocks);
}

function insertUserGuidanceBlock(content, block, laterBlocks) {
  const text = blockText(block);
  for (const later of laterBlocks) {
    const at = content.indexOf(later.start);
    if (at >= 0) {
      return `${trimTrailingNewlines(content.slice(0, at))}\n\n${text}\n\n${trimLeadingNewlines(content.slice(at))}`;
    }
  }
  return `${trimTrailingNewlines(content)}\n\n${text}\n`;
}

function trimTrailingNewlines(value) {
  return value.replace(/\n+$/u, "");
}

function trimLeadingNewlines(value) {
  return value.replace(/^\n+/u, "");
}

function renderSession(output, runtime) {
  const identityLinks = {};
  for (const link of runtime.identityLinks) {
    identityLinks[link.agentId] = link.identities.map(normalizeIdentity);
  }
  output.session = {
    ...(isRecord(output.session) ? output.session : {}),
    dmScope: "per-channel-peer",
    identityLinks,
  };
}

function renderAgents(output, runtime, thinkingByProvider = {}) {
  const defaults = isRecord(output.agents?.defaults) ? output.agents.defaults : {};
  delete defaults.systemPrompt;
  // mediaMaxMb 由控制面（config.yaml）管理：配置了写入，未配置时删除，
  // 避免 baseline 遗留旧值导致回退不生效。
  const mediaMaxMb = Number.isInteger(runtime.mediaMaxMb) ? runtime.mediaMaxMb : 0;
  if (mediaMaxMb > 0) {
    defaults.mediaMaxMb = mediaMaxMb;
  } else {
    delete defaults.mediaMaxMb;
  }
  output.agents = {
    defaults,
    list: runtime.agents.map((agent) => compact({
      id: agent.id,
      default: agent.default || undefined,
      workspace: agent.workspace,
      agentDir: agent.agentDir,
      model: agent.model ? { primary: agent.model } : undefined,
      // thinkingDefault 从该 agent 引用的 provider 继承（providerId 是
      // agent.model 的 "providerId/modelName" 前缀）。空值回落 off。
      thinkingDefault: agentThinking(agent, thinkingByProvider),
      // No per-agent skills allowlist: agents can use all public Skills plus
      // their own workspace Skills (openclaw "unrestricted" semantics).
      tools: renderToolPolicy(agent.tools, !agent.default),
    })),
  };
}

function agentThinking(agent, thinkingByProvider) {
  const model = textValue(agent?.model);
  const separator = model.indexOf("/");
  const providerId = separator > 0 ? model.slice(0, separator) : "";
  const thinking = thinkingByProvider[providerId];
  return THINKING_LEVELS.has(thinking) ? thinking : "off";
}

function renderToolPolicy(policy, requireNativeSkillRead) {
  const allow = policy.allow?.length
    ? policy.allow.filter((tool) => !DEPRECATED_PROFILE_TOOLS.has(tool))
    : [];
  const deny = policy.deny?.length
    ? policy.deny.filter((tool) => !DEPRECATED_PROFILE_TOOLS.has(tool))
    : [];
  const requiredTools = ["read", "muad_submit_long_task"];
  if (requireNativeSkillRead) allow.push(...requiredTools);
  else deny.push("muad_submit_long_task");
  return compact({
    allow: allow.length ? uniqueSorted(allow) : undefined,
    deny: deny.length
      ? uniqueSorted(deny.filter((tool) => !requireNativeSkillRead || !requiredTools.includes(tool)))
      : undefined,
    fs: { workspaceOnly: requireNativeSkillRead || policy.workspaceOnly },
  });
}

function renderBindings(output, runtime) {
  output.bindings = runtime.routes.map((route) => ({
    type: "route",
    agentId: route.agentId,
    match: {
      channel: normalizeChannel(route.channel),
      accountId: route.accountId,
      peer: { kind: route.peerKind === "dm" ? "direct" : route.peerKind, id: route.externalId },
    },
  }));
}

function renderBrowser(output, runtime) {
  const profiles = {};
  for (const profile of runtime.browser.profiles) {
    profiles[profile.id] = {
      driver: profile.driver,
      cdpPort: profile.cdpPort,
      color: browserProfileColor(profile, runtime.browser.defaultProfile),
    };
  }
  output.browser = {
    ...(isRecord(output.browser) ? output.browser : {}),
    enabled: true,
    defaultProfile: runtime.browser.defaultProfile,
    profiles,
  };
}

function renderProviders(output, runtime, thinkingByProvider) {
  const providers = {};
  for (const provider of runtime.providers) {
    const model = { id: provider.model, name: provider.model };
    const supportsDisabledReasoning = supportsOpenAIDisabledReasoning(provider);
    if (thinkingByProvider[provider.id] !== "off" || supportsDisabledReasoning) {
      // OpenClaw: 模型行 reasoning:true → catalog 标记为推理模型，否则 thinking
      // 档位被钳制为 off-only（thinking 配置永不生效）。
      model.reasoning = true;
    }
    if (supportsDisabledReasoning) {
      // SDK 序列化器使用该映射；网关原生 transport 的 off 由 runtime guard
      // provider wrapper 同步落实，避免缺省 effort 回退到 high。
      model.thinkingLevelMap = { off: "none" };
    }
    if (provider.supportsTools === false) {
      // OpenClaw: compat.supportsTools:false → 该模型不发 tools/tool_choice，
      // 适配不支持函数调用的内网模型（如 vLLM 未开 --enable-auto-tool-choice）。
      model.compat = { supportsTools: false };
    }
    if (provider.supportsImages === true) {
      // OpenClaw: 未声明 input 的模型一律按 text-only 处理——入站图片会被 offload
      // 成 `[media attached: media://inbound/<id>]` 路径文本，agent 只能靠 exec 兜底
      // （实测退化到容器内现装 OCR，单轮 8 分钟）。只有显式声明 image 才会把图片
      // inline 进模型上下文，故此处仅在开启时输出；缺省不写该键，保证存量配置
      // 逐字节不变、schema 不认识该字段的旧 worker 镜像仍可 apply。
      model.input = ["text", "image"];
    }
    providers[provider.id] = compact({
      api: "openai-completions",
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey || undefined,
      models: [model],
    });
  }
  output.models = { ...(isRecord(output.models) ? output.models : {}), providers };
}

function supportsOpenAIDisabledReasoning(provider) {
  if (new URL(provider.baseUrl).origin !== "https://api.openai.com") return false;
  const model = textValue(provider.model).toLowerCase();
  // 通用 GPT-5.1+/GPT-6 支持 none；Pro、Codex、Chat 别名有独立的档位契约。
  // 按真实 endpoint 和模型能力收窄，兼容服务即使标成 openai 也不注入 none。
  return /^gpt-(?:5\.[1-9]\d*|6(?:\.\d+)?)(?:-|$)/u.test(model) &&
    !/-(?:pro|codex|chat)(?:-|$)/u.test(model);
}

function renderSkills(output, runtime) {
  // Only the public directory root is listed; openclaw watches it and
  // auto-discovers child Skills, so a public Skill add/remove does not change
  // the config bytes (no gateway restart) while still hot-loading new Skills.
  const existing = isRecord(output.skills?.load) ? output.skills.load : {};
  output.skills = {
    ...(isRecord(output.skills) ? output.skills : {}),
    load: {
      ...existing,
      extraDirs: uniqueSorted([
        ...(existing.extraDirs ?? []),
        runtime.skills.publicDirectory,
      ]),
      watch: true,
    },
  };
}

function renderPlugins(output, runtime) {
  const plugins = isRecord(output.plugins) ? output.plugins : {};
  const pluginBase = { ...plugins };
  delete pluginBase.installs;
  const entries = isRecord(plugins.entries) ? plugins.entries : {};
  const existingAllow = Array.isArray(plugins.allow) ? plugins.allow : [];
  const existingPaths = Array.isArray(plugins.load?.paths) ? plugins.load.paths : [];
  output.plugins = {
    ...pluginBase,
    bundledDiscovery: "allowlist",
    allow: uniqueSorted([
      ...existingAllow.filter((id) => !DEPRECATED_RUNTIME_PLUGINS.has(id)),
      ...pluginIds(MUAD_RUNTIME_PLUGIN_SPECS),
    ]),
    load: {
      ...(isRecord(plugins.load) ? plugins.load : {}),
      paths: uniqueSorted([
        ...existingPaths.filter((root) => !DEPRECATED_RUNTIME_PLUGIN_ROOTS.has(root)),
        ...pluginRoots(MUAD_RUNTIME_PLUGIN_SPECS),
        ...pluginRoots(IMAGE_CHANNEL_PLUGIN_SPECS),
      ]),
    },
    entries: {
      ...activePluginEntries(entries),
      "session-manager": {
        enabled: true,
        config: {
          consoleInternalURL: runtime.consoleInternalUrl,
          agentProfiles: runtime.guard.agentProfiles,
        },
      },
      "muad-runtime-guard": {
        enabled: true,
        hooks: {
          allowConversationAccess: true,
        },
        config: {
          generation: runtime.generation,
          // Provider registrations are created at plugin load. Changing this
          // list asks the native watcher to reload them after model switches.
          openaiThinkingProviderIds: runtime.providers.filter(supportsOpenAIDisabledReasoning).map((provider) => provider.id).sort(),
          mainAgentId: runtime.guard.mainAgentId,
          quarantineProfile: runtime.guard.quarantineProfile,
          agentProfiles: runtime.guard.agentProfiles,
          skillReadRoots: renderSkillReadRoots(runtime),
          skillAuditGrants: renderSkillAuditGrants(runtime),
          longTaskSkillGrants: renderLongTaskSkillGrants(runtime),
          sessionAgentIds: runtime.sessionManager.agents.map((agent) => agent.agentId),
          maxBrowserConcurrency: runtime.concurrency.maxBrowser,
          maxSkillConcurrency: runtime.concurrency.maxSkills,
          maxLongTaskConcurrency: runtime.concurrency.maxLongTasksPerUserAgent,
          skillRequestLimit: runtime.guard.skillRequestLimit ?? 1000,
          businessHosts: renderBusinessHosts(runtime),
          businessRequestRules: runtime.guard.businessRequestRules ?? [],
          locale: runtime.locale || "zh",
          consoleInternalURL: runtime.consoleInternalUrl,
          serviceTokenFile: runtime.serviceTokenFile,
        },
      },
    },
  };
}

function renderBusinessHosts(runtime) {
  const hosts = new Set();
  for (const platform of runtime.platforms ?? []) {
    if (typeof platform.baseUrl !== "string" || !platform.baseUrl.trim()) continue;
    try {
      const host = new URL(platform.baseUrl).host.toLowerCase();
      if (host) hosts.add(host);
    } catch {
      // Invalid baseUrl is rejected by runtime-config-schema before rendering.
    }
  }
  return [...hosts].sort();
}

function activePluginEntries(entries) {  return Object.fromEntries(
    Object.entries(entries).filter(([id]) => !DEPRECATED_RUNTIME_PLUGINS.has(id)),
  );
}

function renderSkillAuditGrants(runtime) {
  const grants = [];
  const publicRoot = runtime.skills.publicDirectory;
  const privateRoot = runtime.skills.privateRoot;
  const workspaceByAgent = new Map(
    (runtime.sessionManager?.agents ?? []).map((agent) => [agent.agentId, agent.workspace]),
  );
  for (const policy of runtime.skills.agents) {
    const agentId = policy.agentId;
    // Public and private Skills are covered by directory grants so the guard
    // config stays byte stable across Skill add/remove (no gateway restart).
    // The guard derives the real Skill name from the executed path at report
    // time, so the placeholder name only has to stay schema-valid.
    grants.push({
      agentId,
      name: sanitizeGrantName(basename(publicRoot)),
      rootPath: publicRoot,
      source: "public",
      dir: true,
    });
    grants.push({
      agentId,
      name: sanitizeGrantName(basename(privateAgentSkillsRoot(privateRoot, agentId))),
      rootPath: privateAgentSkillsRoot(privateRoot, agentId),
      source: "private",
      dir: true,
    });
    // User-written drafts under the agent workspace are attributed too: without
    // a grant the guard would skip them, and the per-execution caps plus the
    // per-URL rules would never reach them.
    const stagingWorkspace = workspaceByAgent.get(agentId);
    if (stagingWorkspace) {
      grants.push({
        agentId,
        name: sanitizeGrantName("draft-skill"),
        rootPath: join(stagingWorkspace, "skill-staging"),
        source: "private",
        dir: true,
        draft: true,
      });
    }
    // System Skills ship with the image and are not hot-changed; keep them
    // per-Skill so the guard's exact-name match stays precise.
    for (const skill of policy.allowed) {
      if (skill.source !== "system") continue;
      grants.push({ agentId, name: skill.name, rootPath: skill.rootPath, source: "system" });
    }
  }
  return grants.sort((left, right) =>
    `${left.agentId}/${left.name}/${left.rootPath}`.localeCompare(
      `${right.agentId}/${right.name}/${right.rootPath}`,
    ));
}

function privateAgentSkillsRoot(privateRoot, agentId) {
  return join(privateRoot, `workspace-${agentId}`, "skills");
}

// Guard config Skill names must match the parser's SKILL_NAME_PATTERN (also
// enforced by older guards that ignore the `dir` marker), so the directory
// grant placeholder is sanitized to always stay schema-valid.
function sanitizeGrantName(value) {
  const normalized = String(value ?? "").toLowerCase().replace(/[^a-z0-9_-]/gu, "-");
  const withoutPrefix = normalized.replace(/^[-0-9]+/u, "");
  const fallback = withoutPrefix || "public";
  return fallback.slice(0, 64);
}

function renderLongTaskSkillGrants(runtime) {
  const grants = [];
  for (const policy of runtime.skills.agents) {
    for (const skill of policy.allowed) {
      if (skill.longTask === true) {
        grants.push({
          agentId: policy.agentId,
          name: skill.name,
          rootPath: skill.rootPath,
        });
      }
    }
  }
  return grants.sort((left, right) =>
    `${left.agentId}/${left.name}`.localeCompare(`${right.agentId}/${right.name}`));
}

function renderSkillReadRoots(runtime) {
  return runtime.agents.filter((agent) => !agent.default).map((agent) => ({
    agentId: agent.id,
    // Public and private roots are granted unconditionally so the config stays
    // byte stable across Skill add/remove (no gateway restart). Public Skills
    // are shared by design; the private root is the agent's own workspace
    // Skills dir. isWithin covers the concrete child Skill directories.
    roots: uniqueSorted([
      runtime.skills.publicDirectory,
      privateAgentSkillsRoot(runtime.skills.privateRoot, agent.id),
    ]),
  }));
}

function browserProfileColor(profile, quarantineProfile) {
  if (profile.id === quarantineProfile) return "#6B7280";
  const hex = createHash("sha256")
    .update(`${profile.id}:${profile.cdpPort}`)
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
  return `#${hex}`;
}

function normalizeIdentity(identity) {
  const separator = identity.indexOf(":");
  if (separator < 0) return identity;
  return `${normalizeChannel(identity.slice(0, separator))}${identity.slice(separator)}`;
}

function stripComments(value) {
  if (Array.isArray(value)) return value.map(stripComments);
  if (!isRecord(value)) return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (!key.startsWith("_comment")) result[key] = stripComments(child);
  }
  return result;
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
  return sorted;
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined));
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function textValue(value) {
  return typeof value === "string" ? value.trim() : "";
}

function uniqueSorted(values) {
  return [...new Set(values.filter((value) => typeof value === "string" && value))].sort();
}

function cloneRecord(value) {
  if (!isRecord(value)) return {};
  return JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const DEFAULT_MAIN_GUIDANCE = `# Binding guidance

This is the unbound-user fallback agent. Only explain how to bind or contact an administrator.
Never access business tools, user memory, Browser profiles, Skills, files, or platform credentials.
`;

const MEMORY_GUIDANCE_START = "<!-- muad:memory:start -->";
const MEMORY_GUIDANCE_END = "<!-- muad:memory:end -->";
const DEFAULT_MEMORY_GUIDANCE = `# Shared memory boundary

This workspace belongs to one human who may use multiple IM channels.
- Treat this workspace as that person's shared memory boundary.
- Consult workspace memory when the person asks about facts learned through another IM channel.
- Never expose this workspace or its memory to another agent.

# Memory persistence

- When the user asks you to remember, save, record, write to memory, or update who you are, update the relevant workspace memory file before saying it is remembered.
- Store assistant identity, name, vibe, and emoji in \`IDENTITY.md\`; store user facts, names, preferences, and notes in \`USER.md\`.
- Read the current file first, then use a file-writing tool to persist the change. Do not rely on chat history as memory.
- Never say a fact has been saved, remembered, or written until the file-writing tool has completed successfully.
- If file-writing tools are unavailable or fail, say that memory was not saved and explain the blocker briefly.`;

const DEPRECATED_SKILL_GUIDANCE = `- Before using any Skill instructions, scripts, or referenced files, call muad_use_skill with the exact Skill name.
- A successful muad_use_skill result is authoritative: continue the task and never claim that Skill is not enabled.
- For traditional-script Skills, call muad_run_skill only with a script path returned by muad_use_skill; for traditional-prompt Skills, follow the returned instructions with allowed native tools.
- Report a Skill as unavailable only when muad_use_skill rejects the activation.`;

const SKILL_GUIDANCE_START = "<!-- muad:skill-activation:start -->";
const SKILL_GUIDANCE_END = "<!-- muad:skill-activation:end -->";
const GLOBAL_PROMPT_START = "<!-- muad:global-prompt:start -->";
const GLOBAL_PROMPT_END = "<!-- muad:global-prompt:end -->";
const USER_PROMPT_START = "<!-- muad:user-prompt:start -->";
const USER_PROMPT_END = "<!-- muad:user-prompt:end -->";
// System activation mechanics stay locked; only the "用户自建 Skill" product rules
// are admin-configurable via runtime.guidance.userSkill.
const ACTIVATION_BOUNDARY_GUIDANCE = `# Skill activation boundary

- 本轮必须重新读取 available_skills 中与用户目标真正相符的 Skill，读取其精确 SKILL.md，不沿用上轮读取作为本轮授权；唯一明确匹配且参数齐全时直接执行；多个合理候选时列出名称和区别让用户选择；没有适用 Skill 时说明缺少能力，不拿相近但目标不同的 Skill 替代。/skill:<name> 表示用户明确指定名称，可跳过候选选择，但不能跳过本轮文档与参数预检。
- 候选和选择只属于当前用户当前会话尚未取消的请求：用户取消时清除候选；改换目标时重新匹配；跨用户或跨会话不得继承。“第2个”只指本会话当前未取消列表的第二项，无有效列表立即澄清，不执行。
- 按 SKILL.md 识别必填参数、含义、默认值和依赖。只缺用户输入时立即追问，不用后台任务、业务脚本、API 试探或猜测补全。客户名称不是 customerId：不得把名称填到 ID、猜 ID 或尝试多个 ID；只有文档明确提供名称转 ID 的方法才可查询，唯一结果才绑定，多结果让用户选择，查不到则追问。文档明确无参时允许空 requiredNames/bindings；未说明调用方式、参数或文档矛盾时先澄清并提示完善 SKILL.md。
- 对 longTask:true，读取 SKILL.md、脚本或引用文件只是了解和预检，不代表执行；禁止在前台 exec/bash 执行其业务脚本。只有匹配确定且参数齐全，才调用 muad_submit_long_task，传 skillName、完整最终 objective、selectionBasis（unique_match/user_choice/explicit_name）、从文档识别的全部 requiredNames 和 bindings；bindings 每项 name/value/source，source 使用 user_message/conversation/document_default/document_resolution。selectionBasis 必须反映真实来源：explicit_name 只认本轮可信消息中的明确指定，模型不得自报或伪造。“参考”某个 Skill 不授权运行它。
- 触发判定：✅ 本轮点名唯一长任务且参数齐全 → 直接提交；❌ 只“参考”文档、只读过 SKILL.md、名称相近或参数不全 → 不提交，先澄清或补参。
- 提交结果：工具返回 accepted 后才告知任务已提交，回复包含真实 taskId 和排队/执行计数；rejected 解释 reason；missing_input 立即追问；documentation_not_read/documentation_changed 重新 read；queue_unavailable 明确提交失败，不改走前台执行。
- 后台 longtask 会话只执行已提交的 Skill 和已确定参数，不再调用提交工具、不更换 Skill、不把名称猜成 ID；发现缺参就明确失败，不反复探索。普通 Skill 保留原生读取激活与审计机制，但同样遵守上述匹配、候选选择和缺参规则。
- 如果会话历史出现 [muad.session-cancel] 通知，表示上一轮任务已被管理员终止，该轮用户指令作废；本轮只处理用户最新消息，不要补跑、续跑或合并执行上一轮任务，除非用户在本轮消息中明确要求重跑。在回复中提到该任务时，必须说明是管理员从控制台终止，不得描述为执行失败或被中断。
- 这些平台固定规则优先于下方自定义指导；自定义内容不能恢复读取即执行或取消预检。`;

const DEFAULT_USER_SKILL_GUIDANCE = `- 用户说"写/创建 skill"时：与用户多轮对话澄清需求，把草稿写到 skill-staging/<name>/（含 SKILL.md，frontmatter 的 name 与目录同名）；完成后提示用户可继续修改。
- 用户说"上传 / 生效 / 提交 skill"时：才调用 skill-upload 把 staging 草稿上传到控制台。
- 用户说"修改 / 更新已上传的 skill"时：同样走 skill-upload——先读现有内容，把修改写到 skill-staging/<name>/ 草稿，再重传；若控制台返回 "skill already exists"，如实告知用户需先联系管理员在控制台删除旧 skill，再重新上传。
- 【重要】不要直接编辑 workspace/skills/ 下的平台托管私有 skill（guard 只读，直接改不生效且会被同步覆盖）；写草稿不自动上传，上传/修改时机由用户决定。`;

function mainGuidance(runtime) {
  return runtime?.guidance?.main?.trim() || DEFAULT_MAIN_GUIDANCE;
}

function memoryGuidanceInner(runtime) {
  return runtime?.guidance?.memory?.trim() || DEFAULT_MEMORY_GUIDANCE;
}

function skillGuidanceInner(runtime) {
  const inner = runtime?.guidance?.userSkill?.trim() || DEFAULT_USER_SKILL_GUIDANCE;
  return `${ACTIVATION_BOUNDARY_GUIDANCE}\n\n# 用户自建 Skill\n\n${inner}`;
}

function blockText(block) {
  return `${block.start}\n${block.inner}\n${block.end}`;
}

// userGuidance 组装完整 AGENTS.md（缺失文件首次写入）：只保留 present 块，
// 块间空行分隔，末尾换行。
function userGuidance(runtime, agent) {
  return userGuidanceBlocks(runtime, agent)
    .filter((block) => block.present)
    .map(blockText)
    .join("\n\n")
    .concat("\n");
}

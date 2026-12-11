import { POD_SERVICE_TOKEN_FILE } from "./binding-client.mjs";

const ID_PATTERN = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u;
const DEFAULT_SKILL_REQUEST_LIMIT = 1_000;
const MAX_SKILL_REQUEST_LIMIT = 1_000_000;
const MAX_BUSINESS_RULE_INTERVAL_MS = 60_000;

export function parseGuardConfig(value) {
  const input = isRecord(value) ? value : {};
  const generation = input.generation;
  const mainAgentId = String(input.mainAgentId ?? "").trim();
  const quarantineProfile = String(input.quarantineProfile ?? "").trim();
  const consoleInternalURL = String(input.consoleInternalURL ?? "").trim();
  const serviceTokenFile = String(input.serviceTokenFile ?? "").trim();
  const locale = String(input.locale ?? "").trim();
  const agentProfiles = parseAgentProfiles(input.agentProfiles);
  const skillReadRoots = parseSkillReadRoots(input.skillReadRoots);
  const skillAuditGrants = parseSkillAuditGrants(input.skillAuditGrants);
  const longTaskSkillGrants = parseLongTaskSkillGrants(input.longTaskSkillGrants);
  const sessionAgentIds = parseAgentIds(input.sessionAgentIds);
  const maxBrowserConcurrency = input.maxBrowserConcurrency;
  const maxSkillConcurrency = input.maxSkillConcurrency;
  const maxLongTaskConcurrency = input.maxLongTaskConcurrency;
  const skillRequestLimit = input.skillRequestLimit;
  const businessHosts = parseBusinessHosts(input.businessHosts);
  const businessRequestRules = parseBusinessRequestRules(input.businessRequestRules);
  const valid = Number.isInteger(generation) && generation > 0 && mainAgentId === "main" &&
    ID_PATTERN.test(quarantineProfile) && validURL(consoleInternalURL) &&
    serviceTokenFile === POD_SERVICE_TOKEN_FILE && agentProfiles !== null && sessionAgentIds !== null &&
    skillReadRoots !== null && skillAuditGrants !== null && sameAgentSet(agentProfiles, sessionAgentIds) &&
    grantsUseMappedAgents(agentProfiles, skillAuditGrants) &&
    longTaskSkillGrants !== null && longTaskGrantsUseMappedAgents(agentProfiles, longTaskSkillGrants) &&
    sameSkillRootAgentSet(agentProfiles, skillReadRoots) &&
    agentProfiles.every((mapping) => mapping.profile !== quarantineProfile) &&
    supportedLocale(locale) &&
    validSkillRequestLimit(skillRequestLimit) &&
    businessHosts !== null && businessRequestRules !== null &&
    positiveInteger(maxBrowserConcurrency) && positiveInteger(maxSkillConcurrency) &&
    positiveInteger(maxLongTaskConcurrency);
  return {
    valid,
    generation: valid ? generation : 0,
    mainAgentId: valid ? mainAgentId : "main",
    quarantineProfile,
    consoleInternalURL,
    serviceTokenFile,
    locale: valid ? locale || "zh" : "zh",
    agentProfiles: agentProfiles ?? [],
    skillReadRoots: skillReadRoots ?? [],
    skillAuditGrants: skillAuditGrants ?? [],
    longTaskSkillGrants: longTaskSkillGrants ?? [],
    sessionAgentIds: sessionAgentIds ?? [],
    maxBrowserConcurrency: positiveInteger(maxBrowserConcurrency) ? maxBrowserConcurrency : 1,
    maxSkillConcurrency: positiveInteger(maxSkillConcurrency) ? maxSkillConcurrency : 1,
    maxLongTaskConcurrency: positiveInteger(maxLongTaskConcurrency) ? maxLongTaskConcurrency : 1,
    skillRequestLimit: validSkillRequestLimit(skillRequestLimit) && skillRequestLimit !== undefined
      ? skillRequestLimit
      : DEFAULT_SKILL_REQUEST_LIMIT,
    businessHosts: businessHosts ?? [],
    businessRequestRules: businessRequestRules ?? [],
  };
}

function parseBusinessHosts(value) {
  // Optional for legacy consoles: a missing field means no host instrumentation.
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const hosts = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const host = item.trim().toLowerCase();
    if (!host || host.length > 255 || /\s|,/u.test(host)) return null;
    hosts.push(host);
  }
  return Array.from(new Set(hosts));
}

function parseBusinessRequestRules(value) {
  // Optional for legacy consoles: a missing field means no per-URL rules.
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) return null;
  const output = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const match = String(item.match ?? "").trim();
    const rulePath = String(item.path ?? "").trim();
    const limit = item.limit === undefined ? 0 : item.limit;
    const intervalMs = item.intervalMs === undefined ? 0 : item.intervalMs;
    if ((match !== "exact" && match !== "glob") || !rulePath.startsWith("/") ||
      rulePath.length > 512 || /\s/u.test(rulePath) || rulePath.includes("://") ||
      !Number.isInteger(limit) || limit < 0 || limit > MAX_SKILL_REQUEST_LIMIT ||
      !Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > MAX_BUSINESS_RULE_INTERVAL_MS) {
      return null;
    }
    output.push({ match, path: rulePath, limit, intervalMs });
  }
  return output;
}

function validSkillRequestLimit(value) {
  // Optional for legacy consoles: a missing field means the documented default.
  return value === undefined ||
    (Number.isInteger(value) && value >= 0 && value <= MAX_SKILL_REQUEST_LIMIT);
}

function parseSkillAuditGrants(value) {
  if (!Array.isArray(value)) return null;
  const seenRoots = new Set();
  const output = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const agentId = String(item.agentId ?? "").trim();
    const name = String(item.name ?? "").trim();
    const rootPath = String(item.rootPath ?? "").trim();
    const source = String(item.source ?? "").trim();
    const dir = item.dir === true;
    const draft = item.draft === true;
    const key = `${agentId}\0${rootPath}`;
    // Directory grants (public/private hot-change scopes) carry a placeholder
    // name; only per-Skill grants are matched by name, so the placeholder does
    // not have to be a valid Skill name. Older guards drop the `dir` marker and
    // enforce the Skill-name pattern on every grant, so the renderer keeps the
    // placeholder schema-valid anyway.
    const nameValid = dir ? name.length > 0 : SKILL_NAME_PATTERN.test(name);
    const dirScopeValid = !dir || source === "public" || source === "private";
    if (!ID_PATTERN.test(agentId) || agentId === "main" || !nameValid || !dirScopeValid ||
      (draft && !dir) || !validSkillScope(source) || !rootPath.startsWith("/") ||
      rootPath.includes("\0") || seenRoots.has(key)) return null;
    seenRoots.add(key);
    output.push({ agentId, name, rootPath, source, dir, ...(draft ? { draft: true } : {}) });
  }
  return output;
}

function parseLongTaskSkillGrants(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const output = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const agentId = String(item.agentId ?? "").trim();
    const name = String(item.name ?? "").trim();
    const rootPath = String(item.rootPath ?? "").trim();
    const key = `${agentId}/${name}`;
    if (!ID_PATTERN.test(agentId) || agentId === "main" || !SKILL_NAME_PATTERN.test(name) ||
      !rootPath.startsWith("/") || rootPath.includes("\0") || seen.has(key)) return null;
    seen.add(key);
    output.push({ agentId, name, rootPath });
  }
  return output;
}

function grantsUseMappedAgents(profiles, grants) {
  const agents = new Set(profiles.map((profile) => profile.agentId));
  return grants.every((grant) => agents.has(grant.agentId));
}

function longTaskGrantsUseMappedAgents(profiles, grants) {
  const agents = new Set(profiles.map((profile) => profile.agentId));
  return grants.every((grant) => agents.has(grant.agentId));
}

function validSkillScope(scope) {
  return scope === "system" || scope === "public" || scope === "private";
}

function parseSkillReadRoots(value) {
  if (!Array.isArray(value)) return null;
  const agents = new Set();
  const output = [];
  for (const item of value) {
    if (!isRecord(item) || !Array.isArray(item.roots)) return null;
    const agentId = String(item.agentId ?? "").trim();
    const roots = item.roots.map((root) => String(root ?? "").trim());
    if (!ID_PATTERN.test(agentId) || agentId === "main" || agents.has(agentId) ||
      roots.some((root) => !root || !root.startsWith("/") || root.includes("\0")) ||
      new Set(roots).size !== roots.length) return null;
    agents.add(agentId);
    output.push({ agentId, roots });
  }
  return output;
}

function sameSkillRootAgentSet(profiles, mappings) {
  if (profiles.length !== mappings.length) return false;
  const expected = new Set(profiles.map((profile) => profile.agentId));
  return mappings.every((mapping) => expected.has(mapping.agentId));
}

function parseAgentIds(value) {
  if (!Array.isArray(value)) return null;
  const unique = new Set();
  for (const entry of value) {
    const agentId = String(entry ?? "").trim();
    if (!ID_PATTERN.test(agentId) || agentId === "main" || unique.has(agentId)) return null;
    unique.add(agentId);
  }
  return [...unique];
}

function sameAgentSet(profiles, agentIds) {
  if (profiles.length !== agentIds.length) return false;
  const expected = new Set(agentIds);
  return profiles.every((profile) => expected.has(profile.agentId));
}

function parseAgentProfiles(value) {
  if (!Array.isArray(value)) return null;
  const agents = new Set();
  const profiles = new Set();
  const output = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const agentId = String(item.agentId ?? "").trim();
    const profile = String(item.profile ?? "").trim();
    if (!ID_PATTERN.test(agentId) || agentId === "main" || !ID_PATTERN.test(profile) ||
      agents.has(agentId) || profiles.has(profile)) return null;
    agents.add(agentId);
    profiles.add(profile);
    output.push({ agentId, profile });
  }
  return output;
}

function validURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function supportedLocale(value) {
  return value === "" || value === "zh" || value === "en";
}

const SKILL_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

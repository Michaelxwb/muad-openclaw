export type Channel = "wecom" | "wechat" | "mattermost";

export type PodState =
  "creating" | "running" | "stopped" | "unhealthy" | "error" | "deleting" | "missing";

export type ApplyStatus = "pending" | "applying" | "applied" | "failed";
export type HumanUserStatus = "pending" | "active" | "disabled" | "deleting";
export type IdentityStatus = "active" | "disabled";
export type BindingCodeStatus = "pending" | "used" | "expired" | "revoked";
export type BindingCodePurpose = "create_user_first_identity" | "add_identity_to_existing_user";
export type PodAction = "start" | "stop" | "restart";
export type SkillScope = "system" | "public" | "private";
export type SkillStatus = "active" | "disabled" | "pending" | "deleted";
export type EffectiveSkillStatus = "effective" | "conflict" | "disabled" | "missing_credential";
export type SkillPolicyAction = "disable" | "allow_override";
export type SkillSource = "user" | "platform";
export type LongTaskStatus =
  "queued" | "running" | "cancelling" | "cancelled" | "succeeded" | "failed";

export interface ApiSuccessResponse<T> {
  code: 0;
  data: T;
}

export interface ApiErrorResponse {
  code: number;
  message: string;
}

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ListResult<T> {
  items: T[];
  total: number;
}

export interface PageQuery {
  page?: number;
  pageSize?: number;
  q?: string;
}

export interface ChannelCredential {
  botId?: string;
  secret?: string;
  botToken?: string;
  baseUrl?: string;
  allowPrivateNetwork?: string;
}

export interface ChannelConfigView {
  botId?: string;
  baseUrl?: string;
  allowPrivateNetwork?: string;
  secretConfigured: boolean;
  botTokenConfigured?: boolean;
  lastUpdated?: string;
}

export interface LLMModelView {
  provider?: string;
  baseUrl?: string;
  model?: string;
  keyConfigured: boolean;
  apiKey?: string;
}

export interface Pod {
  podId: string;
  displayName: string;
  imageTag: string;
  state: PodState;
  channels: string[];
  channelConfigs?: Record<string, ChannelConfigView>;
  channelStatuses?: Record<string, boolean>;
  channelDefaultAccountIds?: Record<string, string>;
  maxUsers: number;
  userCount: number;
  availableSlots: number;
  configGeneration: number;
  appliedGeneration: number;
  generationLag: number;
  skillsPending: boolean;
  lastApplyStatus: ApplyStatus;
  lastApplyError?: string;
  lastAppliedAt?: string;
  serviceTokenFingerprint: string;
  cpuPercent: number;
  cpuMills: number;
  cpuLimitCores: string;
  memMiB: number;
  memLimitMiB: number;
  skillActive: number;
  skillQueued: number;
  browserActive: number;
  browserQueued: number;
  runtimeGuardHealthy: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PodListQuery extends PageQuery {
  state?: Exclude<PodState, "missing">;
}

export interface CreatePodInput {
  podId: string;
  displayName?: string;
  imageTag?: string;
  maxUsers?: number;
  channels?: string[];
  channelConfigs?: Record<string, ChannelCredential>;
  memLimit?: string;
  cpuLimit?: string;
  restartPolicy?: string;
  maxSkillConcurrency?: number;
  maxBrowserConcurrency?: number;
  maxLongTaskConcurrency?: number;
  adoptState?: boolean;
  restoreUsers?: boolean;
}

export interface PatchPodInput {
  displayName?: string;
  imageTag?: string;
  maxUsers?: number;
}

export interface PodDeleteResult {
  podId: string;
  deleted: boolean;
  stateRetained: boolean;
}

export interface PodChannelUpdateResult {
  podId: string;
  channels: string[];
  channelConfigs: Record<string, ChannelConfigView>;
}

export interface PodApplyResult {
  podId: string;
  status: "queued";
  configGeneration: number;
  appliedGeneration: number;
}

export interface PodActionResult {
  podId: string;
  state: PodState;
}

export interface PodUpgradeResult {
  podId: string;
  imageTag: string;
  state: PodState;
  configGeneration: number;
  appliedGeneration: number;
}

export interface HumanUser {
  humanUserId: string;
  podId: string;
  lastPodId?: string;
  modelConfigId: string;
  displayName: string;
  agentId: string;
  browserProfile: string;
  browserCdpPort: number;
  status: HumanUserStatus;
  prompt: string;
  identityCount: number;
  modelConfig: LLMModelView;
  createdAt: string;
  updatedAt: string;
}

export interface HumanUserListQuery extends PageQuery {
  status?: Exclude<HumanUserStatus, "deleting">;
  unbound?: boolean;
}

export interface AttachHumanUsersInput {
  humanUserIds: string[];
  confirmNoMemory?: boolean;
}

export interface IdentityInput {
  channel: string;
  accountId?: string;
  externalId: string;
  externalIdType: string;
  peerKind?: "direct";
}

export interface ActivationInput {
  channel: string;
  accountId?: string;
  expiresInMinutes?: number;
}

interface CreateHumanUserBase {
  displayName: string;
  modelConfigId: string;
  agentId?: string;
  prompt?: string;
}

export type CreateHumanUserInput = CreateHumanUserBase &
  (
    | { identity: IdentityInput; activation?: never }
    | { activation: ActivationInput; identity?: never }
  );

export interface HumanUserActivation {
  bindingCodeId: string;
  code: string;
  expiresAt: string;
}

export type HumanUserBootstrapResult =
  | { humanUser: HumanUser; identity: Identity; activation?: never }
  | { humanUser: HumanUser; activation: HumanUserActivation; identity?: never };

export interface PatchHumanUserInput {
  displayName?: string;
  status?: Exclude<HumanUserStatus, "deleting">;
  prompt?: string;
  modelConfigId?: string;
}

export interface HumanUserDetail {
  humanUser: HumanUser;
  identities: Identity[];
}

export interface HumanUserDeleteResult {
  humanUserId: string;
  podId: string;
  status: "deleting";
}

export interface Identity {
  identityId: string;
  channel: string;
  openclawChannel: string;
  accountId: string;
  externalId: string;
  externalIdType: string;
  peerKind: "direct";
  status: IdentityStatus;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityDeleteResult {
  humanUserId: string;
  identityId: string;
  deleted: boolean;
}

export interface SessionCancelProcess {
  pid: number;
  pgid: number;
  startTime: number;
  uid: number;
  leader: boolean;
  ageSeconds: number;
  cmdline: string;
  fingerprint: string;
}

export interface SessionCancelSkipped {
  notOwner: number;
  envMismatch: number;
  permissionDenied: number;
}

export interface SessionCancelPreview {
  sessionKey: string;
  agentId: string;
  activeRun: { active: boolean; sessionId?: string };
  processes: SessionCancelProcess[];
  skipped: SessionCancelSkipped;
}

export interface SessionCancelExpected {
  pid: number;
  fingerprint: string;
}

export type SessionCancelOutcome = "terminated" | "killed" | "skipped";

export interface SessionCancelProcessResult {
  pid: number;
  outcome: SessionCancelOutcome;
  reason?: string;
}

export interface SessionCancelResultData {
  aborted: boolean;
  drained: boolean;
  confirmed: boolean;
  killed: number;
  remaining: number[];
  processes: SessionCancelProcessResult[];
}

export interface BindingCode {
  bindingCodeId: string;
  codeHint: string;
  humanUserId: string;
  podId: string;
  channel: string;
  openclawChannel: string;
  accountId: string;
  purpose: BindingCodePurpose;
  status: BindingCodeStatus;
  failedAttempts: number;
  expiresAt: string;
  usedAt?: string;
  createdAt: string;
}

export interface BindingCodeCreateResult {
  bindingCode: BindingCode;
  code: string;
}

export interface Platform {
  platform: string;
  displayName: string;
  baseUrl: string;
  authPath: string;
  enabled: boolean;
  updatedAt: string;
}

export interface CreatePlatformInput {
  platform: string;
  displayName: string;
  baseUrl?: string;
  authPath?: string;
  enabled?: boolean;
}

export interface PatchPlatformInput {
  displayName?: string;
  baseUrl?: string;
  authPath?: string;
  enabled?: boolean;
}

export interface DeletePlatformResult {
  platform: string;
  deleted: boolean;
  affectedPodIds: string[];
}

export interface PlatformCredential {
  humanUserId: string;
  platform: string;
  credentials: Record<string, unknown>;
  credentialFingerprint: string;
  platformEnabled: boolean;
  updatedAt: string;
}

export interface PlatformCredentialUpdateResult {
  credential: PlatformCredential;
  cacheInvalidation: "on_next_resolve";
}

export interface PlatformCredentialDeleteResult {
  humanUserId: string;
  platform: string;
  deleted: boolean;
  cacheInvalidation: "on_next_resolve";
}

export interface LLMModelConfig {
  modelConfigId: string;
  displayName: string;
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  supportsTools: boolean;
  supportsImages: boolean;
  thinking: string;
  lastTestAt: string;
  lastTestOK: boolean;
  lastTestError: string;
  boundHumanUserId?: string;
  boundHumanUserName?: string;
  createdAt: string;
  updatedAt: string;
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface LLMModelInput {
  displayName: string;
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  supportsTools?: boolean;
  supportsImages?: boolean;
  thinking?: ThinkingLevel;
}

export interface LLMModelUpdateInput {
  apiKey?: string;
  supportsTools?: boolean;
  supportsImages?: boolean;
  thinking?: ThinkingLevel;
}

export interface LLMModelTestResult {
  modelConfigId?: string;
  displayName: string;
  ok: boolean;
  error?: string;
}

export interface SkillAsset {
  skillId: string;
  name: string;
  scope: SkillScope;
  humanUserId?: string;
  humanUserName?: string;
  podId?: string;
  displayName: string;
  version: string;
  status: SkillStatus;
  sourcePath: string;
  manifestHash: string;
  manifestJson: string;
  entryType: string;
  platformsJson: string;
  browserRequired: boolean;
  longTask: boolean;
  progressSupported: boolean;
  systemProtected: boolean;
  source: SkillSource;
  createdAt: string;
  updatedAt: string;
}

export interface SkillAssetQuery extends PageQuery {
  scope?: SkillScope;
  status?: SkillStatus;
  humanUserId?: string;
  podId?: string;
}

export interface SkillAssetUpdateInput {
  status: SkillStatus;
}

export interface SkillPlatformStatus {
  platform: string;
  credentialStatus: "configured" | "missing" | "platform_disabled" | "platform_missing";
  platformEnabled: boolean;
}

export interface SkillExecutionSummary {
  executionId: string;
  startedAt: string;
}

export interface EffectiveSkill {
  name: string;
  displayName: string;
  effective: boolean;
  effectiveSource: SkillScope;
  source: SkillSource;
  status: EffectiveSkillStatus;
  version: string;
  systemSkillId?: string;
  publicSkillId?: string;
  privateSkillId?: string;
  conflict: boolean;
  conflictReason?: string;
  platforms: SkillPlatformStatus[];
  progressSupported: boolean;
  browserRequired: boolean;
  longTask: boolean;
  runtimePending: boolean;
  lastExecution?: SkillExecutionSummary;
}

export interface SkillPolicy {
  policyId: string;
  humanUserId: string;
  skillName: string;
  action: SkillPolicyAction;
  reason: string;
  createdBy: string;
  expiresAt?: string;
  createdAt: string;
}

export interface SkillPolicyInput {
  skillName: string;
  action: SkillPolicyAction;
  reason?: string;
  expiresAt?: string;
}

export interface PrivateSkillUploadInput {
  bundle: File | Blob;
  filename?: string;
  expectedName?: string;
  platforms?: string[];
  allowOverride?: boolean;
}

export interface PublicSkillUploadInput {
  bundle: File | Blob;
  filename?: string;
  platforms?: string[];
}

export interface PrivateSkillUploadResult {
  skill: SkillAsset;
}

export interface PublicSkillUploadResult {
  skill: SkillAsset;
  affectedPodIds: string[];
}

export interface SkillReloadResult {
  results: Record<string, string>;
  warnings?: string[];
}

export interface PublicSkillStorageStatus {
  driver: "docker" | "k8s" | string;
  name: string;
  namespace: string;
  configured: boolean;
  ready: boolean;
  phase: string;
  accessMode: string;
  storageClass: string;
  size: string;
  message: string;
}

export interface PrivateSkillDeleteResult {
  deleted: boolean;
  skillId: string;
}

export interface SkillExecution {
  executionId: string;
  podId: string;
  humanUserId: string;
  humanUserName?: string;
  agentId: string;
  skillName: string;
  skillScope: SkillScope;
  startedAt: string;
  createdAt: string;
}

export interface SkillExecutionQuery extends PageQuery {
  podId?: string;
  humanUserId?: string;
  agentId?: string;
  skillName?: string;
  scope?: SkillScope;
  startedFrom?: string;
  startedTo?: string;
}

export interface SkillTraceInterface {
  host: string;
  method: string;
  path: string;
  count: number;
}

export interface SkillTraceEvent {
  eventId: string;
  seq: number;
  occurredAt: string;
  kind: string;
  status: string;
  durationMs?: number;
  summary: string;
  detail?: string;
  traceId?: string;
}

export interface SkillExecutionMetrics {
  requestCount: number;
  errorCount: number;
  distinctHosts: number;
  maxBurstPer10s: number;
  throttleWaits: number;
  throttleMs: number;
  topInterfaces: SkillTraceInterface[];
  detailTruncated: boolean;
  aborted: boolean;
  abortReason?: string;
  abortInterface?: string;
  abortCount?: number;
  updatedAt: string;
}

export interface SkillExecutionTrace {
  metrics?: SkillExecutionMetrics | null;
  events: SkillTraceEvent[];
}

export type SkillHealthWindow = "24h" | "7d" | "30d";

export interface SkillHealthQuery {
  window?: SkillHealthWindow;
  limit?: number;
  scope?: SkillScope;
  humanUserId?: string;
}

export interface SkillHealthItem {
  skillName: string;
  skillScope: SkillScope;
  humanUserId: string;
  humanUserName: string;
  executions: number;
  abortedCount: number;
  flaggedCount: number;
  maxRequests: number;
  errorRate: number;
  topInterfaces: SkillTraceInterface[];
  lastExecutionAt: string;
}

export interface SkillHealthResult {
  items: SkillHealthItem[];
}

export interface ResourceValues {
  memLimit: string;
  cpuLimit: string;
  restartPolicy: string;
  maxSkillConcurrency: number;
  maxBrowserConcurrency: number;
  maxLongTaskConcurrency: number;
}

export interface BusinessRequestRule {
  match: "exact" | "glob";
  path: string;
  limit: number;
  intervalMs: number;
}

export interface ResourceConfig {
  memLimit: string;
  cpuLimit: string;
  restartPolicy: string;
  maxSkillConcurrency?: number;
  maxBrowserConcurrency?: number;
  maxLongTaskConcurrency?: number;
  skillRequestLimit?: number;
  businessRequestRules?: BusinessRequestRule[];
}

export interface AgentGuidance {
  userSkill: string;
  memory: string;
  main: string;
  globalPrompt: string;
  updatedAt: string;
}

export interface AgentGuidanceInput {
  userSkill?: string;
  memory?: string;
  main?: string;
  globalPrompt?: string;
}

export interface NotifySettings {
  enabled: boolean;
  webhook: string;
  updatedAt: string;
}

export interface NotifySettingsInput {
  enabled: boolean;
  webhook?: string;
}

export interface NotifyTestResult {
  ok: boolean;
  errcode: number;
  errmsg: string;
}

export interface GlobalResourceConfig extends ResourceConfig {
  skillRequestLimit: number;
  businessRequestRules: BusinessRequestRule[];
  configured: boolean;
  globalOverrides: ResourceValues;
  runtimeDefaults: ResourceValues;
  effective: ResourceValues;
}

export interface PodResourceConfig {
  podId: string;
  overrides: ResourceValues;
  globalDefaults: ResourceValues;
  runtimeDefaults: ResourceValues;
  effective: ResourceValues;
  memoryAlertThresholdMiB: number;
  configGeneration: number;
  appliedGeneration: number;
  lastApplyStatus: ApplyStatus;
  requiresPodRestart?: boolean;
  runtimeConfigChanged?: boolean;
}

export interface PodResourceInput {
  memLimit?: string;
  cpuLimit?: string;
  restartPolicy?: string;
  maxSkillConcurrency?: number;
  maxBrowserConcurrency?: number;
  maxLongTaskConcurrency?: number;
}

export interface LongTask {
  taskId: string;
  podId: string;
  humanUserId: string;
  humanUserName: string;
  poolKey: string;
  poolQueued: number;
  poolRunning: number;
  poolLimit: number;
  agentId: string;
  peerId: string;
  skillName: string;
  skillRoot: string;
  status: LongTaskStatus;
  stateRevision: number;
  cancelRequestedAt?: string;
  cancelRequestedBy?: string;
  cancelledAt?: string;
  canCancel: boolean;
  cancelUnavailableReason?: string;
  submittedAt: string;
  startedAt?: string;
  endedAt?: string;
  terminalReason?: string;
  errorCode?: string;
  updatedAt: string;
  lastSeenAt: string;
}

export type LongTaskCancelOutcome = "cancel_requested" | "cancelled" | "already_terminal";

export interface LongTaskCancelResult {
  taskId: string;
  outcome: LongTaskCancelOutcome;
  status: LongTaskStatus;
  stateRevision: number;
}

export interface LongTaskPool {
  podId: string;
  humanUserId: string;
  poolKey: string;
  poolQueued: number;
  poolRunning: number;
  poolLimit: number;
  agentId: string;
  peerId: string;
  updatedAt: string;
  lastSeenAt: string;
}

export interface LongTaskListResult extends PageResult<LongTask> {
  pools: LongTaskPool[];
}

export interface LongTaskQuery extends PageQuery {
  podId?: string;
  humanUserId?: string;
  agentId?: string;
  skillName?: string;
  poolKey?: string;
  status?: LongTaskStatus;
}

export interface AuditMetadata {
  podId?: string;
  humanUserId?: string;
  agentId?: string;
  identityId?: string;
  bindingCodeId?: string;
  platform?: string;
  skillId?: string;
  skillName?: string;
  fingerprint?: string;
  status?: string;
  errorCode?: string;
  generation?: number;
  appliedGeneration?: number;
  count?: number;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  target: string;
  targetType: "pod" | "human_user" | "identity" | "binding_code" | "platform" | "skill" | "generic";
  humanUserName?: string;
  payload: string;
  metadata: AuditMetadata;
  ts: string;
}

export interface AuditQuery {
  actor?: string;
  action?: string;
  target?: string;
  podId?: string;
  humanUserId?: string;
  identityId?: string;
  bindingCodeId?: string;
  from?: string;
  to?: string;
  offset?: number;
  limit?: number;
}

export interface Alert {
  podId: string;
  level: "P1" | "P2" | "P3";
  kind: string;
  message: string;
  details?: Record<string, unknown>;
}

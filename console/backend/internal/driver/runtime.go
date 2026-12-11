package driver

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"path"
	"regexp"
	"strings"
)

const (
	RuntimeConfigVersion     = 1
	RuntimeConfigDirectory   = "/run/muad-config"
	RuntimeConfigFileName    = "runtime.json"
	RuntimeConfigFilePath    = RuntimeConfigDirectory + "/" + RuntimeConfigFileName
	PodServiceTokenPath      = "/run/secrets/muad/pod-service-token"
	DefaultQuarantineProfile = "quarantine"
	DefaultQuarantineCDPPort = 18801
	DefaultRuntimeUID        = 1000
	DefaultRuntimeGID        = 1000
	// DefaultSkillRequestLimit is the per-execution, per-interface request cap
	// applied when the control plane has not persisted an explicit value.
	DefaultSkillRequestLimit = 1000
	// MaxSkillRequestLimit bounds the configurable per-execution request cap.
	MaxSkillRequestLimit = 1000000
	// MaxBusinessRequestRules bounds the per-URL rule list size.
	MaxBusinessRequestRules = 50
	// MaxBusinessRequestIntervalMs bounds the optional per-URL throttle.
	MaxBusinessRequestIntervalMs = 60000
)

type RuntimeStartupMode string

const (
	RuntimeStartupEnv  RuntimeStartupMode = "env"
	RuntimeStartupFile RuntimeStartupMode = "file"
)

// RuntimeStartupSnapshot contains sensitive recovery material; never log it.
type RuntimeStartupSnapshot struct {
	Mode        RuntimeStartupMode
	ImageTag    string
	RuntimeJSON []byte
	Environment map[string]string
}

type RuntimeStartupPayload struct {
	RuntimeJSON []byte
	Environment map[string]string
}

// BuildRuntimeStartupPayload validates before serializing the file input.
func BuildRuntimeStartupPayload(spec PodSpec) (RuntimeStartupPayload, error) {
	if spec.PodID != spec.MultiUser.PodID {
		return RuntimeStartupPayload{}, ErrInvalidPodSpec
	}
	if err := spec.MultiUser.Validate(); err != nil {
		return RuntimeStartupPayload{}, err
	}
	raw, err := json.Marshal(spec.MultiUser)
	if err != nil {
		return RuntimeStartupPayload{}, fmt.Errorf("serialize runtime config: %w", err)
	}
	env, err := buildRuntimeFileEnv(spec)
	if err != nil {
		return RuntimeStartupPayload{}, err
	}
	return RuntimeStartupPayload{RuntimeJSON: raw, Environment: env}, nil
}

func buildRuntimeFileEnv(spec PodSpec) (map[string]string, error) {
	env := map[string]string{"MUAD_POD_ID": spec.PodID, "CHANNELS": strings.Join(spec.Channels, ","),
		"MUAD_RUNTIME_CONFIG_FILE": RuntimeConfigFilePath}
	if len(spec.ChannelConfigs) > 0 {
		raw, err := json.Marshal(spec.ChannelConfigs)
		if err != nil {
			return nil, fmt.Errorf("serialize channel config: %w", err)
		}
		env["CHANNEL_CONFIGS"] = string(raw)
	}
	putIf(env, "MUAD_CONSOLE_INTERNAL_URL", spec.MultiUser.ConsoleInternalURL)
	putIf(env, "OPENCLAW_GATEWAY_TOKEN", spec.GatewayToken)
	putIf(env, "MUAD_AUTOMATION_URL", spec.AutomationPlatformURL)
	putIf(env, "MUAD_AUTH_TOKEN", spec.AutomationPlatformToken)
	return env, nil
}

// SkillEnvFilePath is the env var the runtime and business Skills read to
// locate their .env file. Kept in sync with OpenClaw Skill conventions.
const SkillEnvFilePathEnvVar = "MSS_ENV_PATH"

// MaxSkillEnvFileContentBytes caps the inline Secret content. A .env file is a
// few KiB at most; the limit keeps a mistyped paste from bloating every
// Deployment reconcile and from approaching the 1 MiB Secret ceiling. The
// config loader enforces the same number, so both layers must agree.
const MaxSkillEnvFileContentBytes = 64 * 1024

// ValidateSkillEnvFile accepts empty (= feature disabled) or an absolute file
// path inside a dedicated directory. A bare "/" or a top-level path would
// mount the whole read-only Secret over a system directory. Exported so the
// config loader rejects the same values at startup instead of at Pod creation.
func ValidateSkillEnvFile(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return nil
	}
	// A tab survives TrimSpace but makes the path unaddressable and, in docker,
	// reaches the "-v" argument as a single token no shell would have produced.
	if !strings.HasPrefix(trimmed, "/") || strings.ContainsAny(trimmed, "\n\r\t\x00") {
		return fmt.Errorf("%w: skill env file must be an absolute path without control characters", ErrInvalidPodSpec)
	}
	// The docker driver splices this path into a "-v host:container:ro" argument,
	// so a ':' would silently split the fields: "/opt/x/.env.ppt:Z" is parsed as
	// target "/opt/x/.env.ppt" with mode "Z:ro" instead of being rejected. K8s
	// consumes the same DTO, so reject it once here for both drivers.
	if strings.Contains(trimmed, ":") {
		return fmt.Errorf("%w: skill env file must not contain ':'", ErrInvalidPodSpec)
	}
	// The overlap checks compare paths as strings, so a ".." segment would smuggle
	// the mount into a reserved directory while looking innocent to them (e.g.
	// /opt/x/../run/secrets/muad/.env.ppt). K8s resolves the path and rejects the
	// resulting duplicate mountPath, leaving the Pod Pending, so reject any
	// non-clean path outright instead of trying to normalise it.
	if path.Clean(trimmed) != trimmed {
		return fmt.Errorf("%w: skill env file must be a clean path without . or .. segments", ErrInvalidPodSpec)
	}
	if dir := skillEnvFileMountDir(trimmed); dir == "" || dir == "/" {
		return fmt.Errorf("%w: skill env file must live in a dedicated directory", ErrInvalidPodSpec)
	}
	return nil
}

// validateSkillEnvFileContent checks the inline Secret content against the file
// it is meant to fill. Content without a path can never reach a container, and a
// NUL cannot survive the Secret round-trip, so both are rejected here rather
// than becoming a silently empty or truncated .env inside the Pod.
func validateSkillEnvFileContent(file, content string) error {
	if content == "" {
		return nil
	}
	if strings.TrimSpace(file) == "" {
		return fmt.Errorf("%w: skill env content requires a file path", ErrInvalidPodSpec)
	}
	if strings.ContainsRune(content, 0) {
		return fmt.Errorf("%w: skill env content must not contain NUL bytes", ErrInvalidPodSpec)
	}
	if len(content) > MaxSkillEnvFileContentBytes {
		return fmt.Errorf("%w: skill env content exceeds %d bytes", ErrInvalidPodSpec, MaxSkillEnvFileContentBytes)
	}
	return nil
}

// skillEnvEnvValue is the value exported as MSS_ENV_PATH: the configured file
// path, or empty when the feature is off.
func skillEnvEnvValue(file string) string {
	return strings.TrimSpace(file)
}

// pathIsInside reports whether p is equal to or below root. Both are container
// paths, so only "/" is a separator.
func pathIsInside(p, root string) bool {
	p = strings.TrimSuffix(p, "/")
	root = strings.TrimSuffix(root, "/")
	if p == "" || root == "" {
		return false
	}
	return p == root || strings.HasPrefix(p, root+"/")
}

// skillEnvReservedMounts lists the container directories that are always
// occupied by another mount in the same Pod, whatever the runtime and the
// configuration: the service-token Secret lives under /run/secrets/muad, and
// file-mode runtime config lives under RuntimeConfigDirectory.
//
// Both drivers must reject a Skill env directory that overlaps any of these.
// Keeping the list in one place is the point: when docker and k8s disagree, the
// same config value is accepted by one driver and rejected by the other, which
// means a Pod that "applies fine" locally can never start in the cluster.
func skillEnvReservedMounts(spec PodSpec) []string {
	reserved := []string{"/run/secrets/muad"}
	if spec.MultiUser.Version != 0 {
		reserved = append(reserved, RuntimeConfigDirectory)
	}
	return reserved
}

// validateSkillEnvMountDir rejects a Skill env file whose directory overlaps
// (equal to, inside, or containing) any of the reserved container mounts.
// The overlap is checked in both directions because equal paths are rejected as
// a duplicate mountPath and nested paths as an unsupported overlap.
func validateSkillEnvMountDir(file string, reserved []string) error {
	dir := skillEnvFileMountDir(file)
	if dir == "" {
		return fmt.Errorf("%w: skill env file %q is not a file path", ErrInvalidPodSpec, file)
	}
	for _, mount := range reserved {
		if mount == "" {
			continue
		}
		if pathIsInside(dir, mount) || pathIsInside(mount, dir) {
			return fmt.Errorf("%w: skill env file directory %q overlaps the reserved mount %q",
				ErrInvalidPodSpec, dir, mount)
		}
	}
	return nil
}

// skillEnvFileMountDir returns the directory the Secret must be mounted at so
// that the env file lands exactly on the configured path.
func skillEnvFileMountDir(file string) string {
	trimmed := strings.TrimSpace(file)
	idx := strings.LastIndex(trimmed, "/")
	if idx <= 0 || idx == len(trimmed)-1 {
		return ""
	}
	return trimmed[:idx]
}

var (
	ErrInvalidPodSpec       = errors.New("driver: invalid Pod spec")
	ErrInvalidRuntimeConfig = errors.New("driver: invalid runtime config")
	ErrRetainedState        = errors.New("driver: retained state requires explicit adoption")
	podIDPattern            = regexp.MustCompile(`^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$`)
)

// PodSpec is the runtime-agnostic desired state for one multi-user workload.
type PodSpec struct {
	PodID                   string
	Channels                []string
	ChannelConfigs          map[string]json.RawMessage
	ImageTag                string
	GatewayToken            string
	AutomationPlatformURL   string
	AutomationPlatformToken string
	MultiUser               RuntimeConfigV1
	Resource                ResourceSpec
	ServiceToken            SecretFileSpec
	// SkillEnvFile is the worker-side absolute path of the business Skill env
	// file, e.g. /opt/openclaw-secret/.env.ppt. Non-empty = mount a per-Pod
	// Secret there (read-only) and export MSS_ENV_PATH so Skills read their
	// keys from it instead of the read-only Skill root. Empty keeps the
	// previous behaviour unchanged.
	SkillEnvFile string
	// SkillEnvHostFile is the same file's path on the Console host. Only the
	// docker driver uses it: k8s delivers the file through a Secret, while
	// docker has no Secret equivalent and must bind-mount a host path. Required
	// by the docker driver whenever SkillEnvFile is set.
	SkillEnvHostFile string
	// SkillEnvFileContent is the file content written into the k8s Secret. Empty
	// means "leave whatever is there": the Secret is created as an empty
	// placeholder and an existing one is never overwritten, so an operator who
	// wrote the key by hand keeps it. Non-empty makes the configured content the
	// single source of truth and replaces the Secret on each reconcile.
	SkillEnvFileContent string
	AdoptState          bool
}

// ResourceSpec contains already-resolved Pod resource and concurrency limits.
type ResourceSpec struct {
	MemLimit               string
	CPULimit               string
	RestartPolicy          string
	MaxSkillConcurrency    int
	MaxBrowserConcurrency  int
	MaxLongTaskConcurrency int
}

// SecretFileSpec describes one runtime secret mount. Value is never serialized.
type SecretFileSpec struct {
	Name          string
	ContainerPath string
	Value         string `json:"-"`
	Mode          uint32
	UID           int64
	GID           int64
}

// RuntimeConfigV1 is the versioned Go/Node configuration contract.
type RuntimeConfigV1 struct {
	Version            int                   `json:"version"`
	PodID              string                `json:"podId"`
	Generation         int64                 `json:"generation"`
	ConsoleInternalURL string                `json:"consoleInternalUrl"`
	ServiceTokenFile   string                `json:"serviceTokenFile"`
	Locale             string                `json:"locale,omitempty"`
	MediaMaxMb         int                   `json:"mediaMaxMb,omitempty"`
	Concurrency        RuntimeConcurrency    `json:"concurrency"`
	Channels           RuntimeChannels       `json:"channels"`
	Agents             []RuntimeAgent        `json:"agents"`
	Routes             []RuntimeRoute        `json:"routes"`
	IdentityLinks      []RuntimeIdentityLink `json:"identityLinks"`
	Browser            RuntimeBrowser        `json:"browser"`
	Providers          []RuntimeProvider     `json:"providers"`
	Platforms          []RuntimePlatform     `json:"platforms"`
	Skills             RuntimeSkills         `json:"skills"`
	SessionManager     RuntimeSessionManager `json:"sessionManager"`
	Guard              RuntimeGuard          `json:"guard"`
	Guidance           RuntimeGuidance       `json:"guidance,omitempty"`
}

// RuntimeGuidance carries admin-configurable agent workspace guidance that the
// runtime renderer writes into AGENTS.md / BOOTSTRAP.md. Empty fields fall back
// to the renderer's built-in defaults.
type RuntimeGuidance struct {
	UserSkill    string `json:"userSkill,omitempty"`
	Memory       string `json:"memory,omitempty"`
	Main         string `json:"main,omitempty"`
	GlobalPrompt string `json:"globalPrompt,omitempty"`
}

type RuntimeConcurrency struct {
	MaxSkills                int `json:"maxSkills"`
	MaxBrowser               int `json:"maxBrowser"`
	MaxLongTasksPerUserAgent int `json:"maxLongTasksPerUserAgent"`
}

// validLocale 允许缺省（""，渲染为 zh）或 zh/en；其他值视为配置错误。
func validLocale(locale string) bool {
	return locale == "" || locale == "zh" || locale == "en"
}

type RuntimeChannels struct {
	Enabled []string                   `json:"enabled"`
	Configs map[string]json.RawMessage `json:"configs"`
}

type RuntimeAgent struct {
	ID             string            `json:"id"`
	Default        bool              `json:"default"`
	Status         string            `json:"status"`
	Workspace      string            `json:"workspace"`
	AgentDir       string            `json:"agentDir"`
	BrowserProfile string            `json:"browserProfile,omitempty"`
	Model          string            `json:"model,omitempty"`
	Prompt         string            `json:"prompt,omitempty"`
	Skills         []string          `json:"skills"`
	Tools          RuntimeToolPolicy `json:"tools"`
}

type RuntimeToolPolicy struct {
	Allow         []string `json:"allow,omitempty"`
	Deny          []string `json:"deny,omitempty"`
	WorkspaceOnly bool     `json:"workspaceOnly"`
}

type RuntimeRoute struct {
	AgentID    string `json:"agentId"`
	Channel    string `json:"channel"`
	AccountID  string `json:"accountId"`
	PeerKind   string `json:"peerKind"`
	ExternalID string `json:"externalId"`
}

type RuntimeIdentityLink struct {
	AgentID    string   `json:"agentId"`
	Identities []string `json:"identities"`
}

type RuntimeBrowser struct {
	DefaultProfile string                  `json:"defaultProfile"`
	Profiles       []RuntimeBrowserProfile `json:"profiles"`
}

type RuntimeBrowserProfile struct {
	ID      string `json:"id"`
	Driver  string `json:"driver"`
	CDPPort int    `json:"cdpPort"`
}

type RuntimeProvider struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	BaseURL  string `json:"baseUrl"`
	APIKey   string `json:"apiKey"`
	Model    string `json:"model"`
	// SupportsTools 标记该模型是否支持函数调用，缺省 nil = 支持（默认开启）。
	// 仅当 false 时输出 supportsTools:false，renderer 会写成 OpenClaw 的
	// compat.supportsTools:false，模型不再收到 tools/tool_choice。省略字段
	// 保证旧 worker 镜像（schema 不认识 supportsTools）在默认场景下仍可 apply。
	SupportsTools *bool `json:"supportsTools,omitempty"`
	// SupportsImages 标记该模型是否接受图片输入。注意缺省语义与 SupportsTools
	// **相反**：OpenClaw 对未声明 input 的模型一律按 text-only 处理，因此
	// nil = 不支持图片（字段不出现），仅当 true 时输出。renderer 据此写出
	// input:["text","image"]，图片才会 inline 进模型上下文而不是 offload 成路径。
	SupportsImages *bool `json:"supportsImages,omitempty"`
	// Thinking 是思考档位（off/minimal/low/medium/high/xhigh/max）。缺省/off
	// 时字段不输出，与 SupportsTools 的旧 worker 兼容模式一致：旧 worker 镜像
	// （schema 不认识 thinking）在默认场景下仍可 apply。renderer 会把非空档位
	// 写成引用该 provider 的 agent 的 thinkingDefault。
	Thinking *string `json:"thinking,omitempty"`
}

type RuntimePlatform struct {
	ID          string          `json:"id"`
	DisplayName string          `json:"displayName"`
	BaseURL     string          `json:"baseUrl,omitempty"`
	Config      json.RawMessage `json:"config"`
}

type RuntimeSkills struct {
	PublicDirectory string               `json:"publicDirectory"`
	PrivateRoot     string               `json:"privateRoot"`
	Agents          []RuntimeAgentSkills `json:"agents"`
}

type RuntimeAgentSkills struct {
	AgentID string              `json:"agentId"`
	Allowed []RuntimeSkillGrant `json:"allowed"`
}

type RuntimeSkillGrant struct {
	Name        string   `json:"name"`
	Source      string   `json:"source"`
	SkillID     string   `json:"skillId"`
	Version     string   `json:"version"`
	EntryType   string   `json:"entryType"`
	RootPath    string   `json:"rootPath"`
	LongTask    bool     `json:"longTask"`
	ScriptFiles []string `json:"scriptFiles"`
}

type RuntimeSessionManager struct {
	Agents []RuntimeSessionAgent `json:"agents"`
}

type RuntimeSessionAgent struct {
	AgentID        string `json:"agentId"`
	Workspace      string `json:"workspace"`
	StoreDirectory string `json:"storeDirectory"`
}

type RuntimeGuard struct {
	MainAgentID       string                `json:"mainAgentId"`
	QuarantineProfile string                `json:"quarantineProfile"`
	AgentProfiles     []RuntimeAgentProfile `json:"agentProfiles"`
	// SkillRequestLimit is the per-execution request cap enforced by the guard
	// when injecting MUAD_SKILL_REQUEST_LIMIT; 0 means unlimited.
	SkillRequestLimit int `json:"skillRequestLimit"`
	// BusinessRequestRules are the administrator-defined per-URL caps injected
	// as MUAD_URL_REQUEST_RULES; empty means no per-URL rules.
	BusinessRequestRules []RuntimeRequestRule `json:"businessRequestRules,omitempty"`
}

// RuntimeRequestRule is one administrator-defined business interface rule.
// Limit 0 inherits the global SkillRequestLimit; IntervalMs 0 disables
// throttling. Path is matched against the normalized request path.
type RuntimeRequestRule struct {
	Match      string `json:"match"` // exact | glob
	Path       string `json:"path"`
	Limit      int    `json:"limit,omitempty"`
	IntervalMs int    `json:"intervalMs,omitempty"`
}

type RuntimeAgentProfile struct {
	AgentID string `json:"agentId"`
	Profile string `json:"profile"`
}

// Validate checks the cross-runtime invariants required before rendering.
func (config RuntimeConfigV1) Validate() error {
	if config.Version != RuntimeConfigVersion || !podIDPattern.MatchString(config.PodID) || config.Generation <= 0 {
		return ErrInvalidRuntimeConfig
	}
	if strings.TrimSpace(config.ConsoleInternalURL) == "" || config.ServiceTokenFile != PodServiceTokenPath {
		return ErrInvalidRuntimeConfig
	}
	if config.Concurrency.MaxSkills <= 0 || config.Concurrency.MaxBrowser <= 0 ||
		config.Concurrency.MaxLongTasksPerUserAgent <= 0 {
		return ErrInvalidRuntimeConfig
	}
	if !validLocale(config.Locale) {
		return ErrInvalidRuntimeConfig
	}
	if config.Guard.SkillRequestLimit < 0 || config.Guard.SkillRequestLimit > MaxSkillRequestLimit {
		return ErrInvalidRuntimeConfig
	}
	if err := validateRuntimeRequestRules(config.Guard.BusinessRequestRules); err != nil {
		return err
	}
	if err := validateRuntimeChannels(config.Channels); err != nil {
		return err
	}
	if err := validateRuntimeAgents(config.Agents); err != nil {
		return err
	}
	if err := validateRuntimeBrowser(config.Browser, config.Agents); err != nil {
		return err
	}
	return validateRuntimeReferences(config)
}

func validateRuntimeRequestRules(rules []RuntimeRequestRule) error {
	if len(rules) > MaxBusinessRequestRules {
		return ErrInvalidRuntimeConfig
	}
	for _, rule := range rules {
		if rule.Match != "exact" && rule.Match != "glob" {
			return ErrInvalidRuntimeConfig
		}
		if !strings.HasPrefix(rule.Path, "/") || len(rule.Path) > 512 ||
			strings.ContainsAny(rule.Path, " \t\r\n") || strings.Contains(rule.Path, "://") {
			return ErrInvalidRuntimeConfig
		}
		if rule.Limit < 0 || rule.Limit > MaxSkillRequestLimit ||
			rule.IntervalMs < 0 || rule.IntervalMs > MaxBusinessRequestIntervalMs {
			return ErrInvalidRuntimeConfig
		}
	}
	return nil
}

func validateRuntimeChannels(channels RuntimeChannels) error {
	if len(channels.Enabled) == 0 || channels.Configs == nil {
		return ErrInvalidRuntimeConfig
	}
	seen := make(map[string]struct{}, len(channels.Enabled))
	for _, channel := range channels.Enabled {
		if !podIDPattern.MatchString(channel) {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := seen[channel]; exists {
			return ErrInvalidRuntimeConfig
		}
		seen[channel] = struct{}{}
	}
	for channel, raw := range channels.Configs {
		if _, exists := seen[channel]; !exists || !json.Valid(raw) || len(raw) == 0 {
			return ErrInvalidRuntimeConfig
		}
		var value map[string]string
		if err := json.Unmarshal(raw, &value); err != nil || value == nil {
			return ErrInvalidRuntimeConfig
		}
	}
	return nil
}

// Validate checks Pod deployment fields and, in file mode, the embedded Runtime
// DTO. It is safe to call for every spec: in env mode MultiUser is deliberately
// zero (the workload boots from env vars), so only the parts that are meaningful
// in that mode are enforced. Callers must not gate on Version themselves — a
// gated call is how an env-mode spec used to reach the cluster unvalidated.
func (spec PodSpec) Validate() error {
	if !podIDPattern.MatchString(spec.PodID) || strings.TrimSpace(spec.ImageTag) == "" {
		return ErrInvalidPodSpec
	}
	if spec.ServiceToken.ContainerPath != PodServiceTokenPath ||
		strings.TrimSpace(spec.ServiceToken.Value) == "" {
		return ErrInvalidPodSpec
	}
	if err := ValidateSkillEnvFile(spec.SkillEnvFile); err != nil {
		return err
	}
	if err := validateSkillEnvFileContent(spec.SkillEnvFile, spec.SkillEnvFileContent); err != nil {
		return err
	}
	if spec.Resource.MaxSkillConcurrency <= 0 || spec.Resource.MaxBrowserConcurrency <= 0 ||
		spec.Resource.MaxLongTaskConcurrency <= 0 ||
		!IsValidRestartPolicy(spec.Resource.RestartPolicy) {
		return ErrInvalidPodSpec
	}
	if spec.MultiUser.Version == 0 {
		return nil
	}
	if spec.MultiUser.PodID != spec.PodID {
		return ErrInvalidPodSpec
	}
	if err := spec.MultiUser.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidPodSpec, err)
	}
	return nil
}

// DecodeRuntimeConfig rejects unknown fields and trailing JSON values.
func DecodeRuntimeConfig(reader io.Reader) (RuntimeConfigV1, error) {
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	var config RuntimeConfigV1
	if err := decoder.Decode(&config); err != nil {
		return RuntimeConfigV1{}, fmt.Errorf("decode runtime config: %w", err)
	}
	var trailing json.RawMessage
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		return RuntimeConfigV1{}, errors.New("decode runtime config: trailing JSON value")
	}
	if err := config.Validate(); err != nil {
		return RuntimeConfigV1{}, err
	}
	return config, nil
}

func validateRuntimeAgents(agents []RuntimeAgent) error {
	if len(agents) == 0 || agents[0].ID != "main" || !agents[0].Default {
		return ErrInvalidRuntimeConfig
	}
	ids := make(map[string]struct{}, len(agents))
	defaultCount := 0
	for _, agent := range agents {
		if !podIDPattern.MatchString(agent.ID) || agent.Workspace == "" || agent.AgentDir == "" ||
			agent.Skills == nil || hasInvalidOrDuplicateSkills(agent.Skills) {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := ids[agent.ID]; exists {
			return ErrInvalidRuntimeConfig
		}
		ids[agent.ID] = struct{}{}
		if agent.Default {
			defaultCount++
		}
	}
	if defaultCount != 1 {
		return ErrInvalidRuntimeConfig
	}
	return nil
}

func hasInvalidOrDuplicateSkills(skills []string) bool {
	seen := make(map[string]struct{}, len(skills))
	for _, skill := range skills {
		if !podIDPattern.MatchString(skill) {
			return true
		}
		if _, duplicate := seen[skill]; duplicate {
			return true
		}
		seen[skill] = struct{}{}
	}
	return false
}

func validateRuntimeBrowser(browser RuntimeBrowser, agents []RuntimeAgent) error {
	if browser.DefaultProfile != DefaultQuarantineProfile || len(browser.Profiles) == 0 {
		return ErrInvalidRuntimeConfig
	}
	profiles := make(map[string]struct{}, len(browser.Profiles))
	ports := make(map[int]struct{}, len(browser.Profiles))
	for _, profile := range browser.Profiles {
		if !podIDPattern.MatchString(profile.ID) || profile.CDPPort < 1024 || profile.CDPPort > 65535 {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := profiles[profile.ID]; exists {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := ports[profile.CDPPort]; exists {
			return ErrInvalidRuntimeConfig
		}
		profiles[profile.ID] = struct{}{}
		ports[profile.CDPPort] = struct{}{}
	}
	if _, exists := profiles[browser.DefaultProfile]; !exists {
		return ErrInvalidRuntimeConfig
	}
	return validateAgentProfiles(agents, profiles)
}

func validateAgentProfiles(agents []RuntimeAgent, profiles map[string]struct{}) error {
	for _, agent := range agents {
		if agent.ID == "main" && agent.BrowserProfile != "" {
			return ErrInvalidRuntimeConfig
		}
		if agent.BrowserProfile != "" {
			if _, exists := profiles[agent.BrowserProfile]; !exists {
				return ErrInvalidRuntimeConfig
			}
		}
	}
	return nil
}

func validateRuntimeReferences(config RuntimeConfigV1) error {
	agents := make(map[string]RuntimeAgent, len(config.Agents))
	for _, agent := range config.Agents {
		agents[agent.ID] = agent
	}
	for _, route := range config.Routes {
		if _, exists := agents[route.AgentID]; !exists || route.Channel == "" ||
			route.AccountID == "" || route.PeerKind == "" || route.ExternalID == "" {
			return ErrInvalidRuntimeConfig
		}
	}
	providers := make(map[string]struct{}, len(config.Providers))
	for _, provider := range config.Providers {
		if provider.ID == "" || provider.Provider == "" || provider.Model == "" {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := providers[provider.ID]; exists {
			return ErrInvalidRuntimeConfig
		}
		providers[provider.ID] = struct{}{}
	}
	if err := validateAgentModels(config.Agents, providers); err != nil {
		return err
	}
	if err := validateIdentityLinks(config.IdentityLinks, agents); err != nil {
		return err
	}
	if err := validatePlatforms(config.Platforms); err != nil {
		return err
	}
	if err := validateRuntimeSkills(config.Skills, agents); err != nil {
		return err
	}
	return validateRuntimeMappings(config, agents)
}

func validateAgentModels(agents []RuntimeAgent, providers map[string]struct{}) error {
	for _, agent := range agents {
		if agent.Model == "" {
			continue
		}
		parts := strings.SplitN(agent.Model, "/", 2)
		if len(parts) != 2 || parts[1] == "" {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := providers[parts[0]]; !exists {
			return ErrInvalidRuntimeConfig
		}
	}
	return nil
}

func validateIdentityLinks(links []RuntimeIdentityLink, agents map[string]RuntimeAgent) error {
	seen := make(map[string]struct{}, len(links))
	for _, link := range links {
		if len(link.Identities) == 0 {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := agents[link.AgentID]; !exists || link.AgentID == "main" {
			return ErrInvalidRuntimeConfig
		}
		if _, duplicate := seen[link.AgentID]; duplicate {
			return ErrInvalidRuntimeConfig
		}
		seen[link.AgentID] = struct{}{}
		for _, identity := range link.Identities {
			if !strings.Contains(identity, ":") {
				return ErrInvalidRuntimeConfig
			}
		}
	}
	return nil
}

func validatePlatforms(platforms []RuntimePlatform) error {
	seen := make(map[string]struct{}, len(platforms))
	for _, platform := range platforms {
		if platform.ID == "" || platform.DisplayName == "" || !json.Valid(platform.Config) {
			return ErrInvalidRuntimeConfig
		}
		if platform.BaseURL != "" {
			parsed, err := url.Parse(platform.BaseURL)
			if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
				return ErrInvalidRuntimeConfig
			}
		}
		if _, duplicate := seen[platform.ID]; duplicate {
			return ErrInvalidRuntimeConfig
		}
		seen[platform.ID] = struct{}{}
	}
	return nil
}

func validateRuntimeSkills(skills RuntimeSkills, agents map[string]RuntimeAgent) error {
	if strings.TrimSpace(skills.PublicDirectory) == "" || strings.TrimSpace(skills.PrivateRoot) == "" {
		return ErrInvalidRuntimeConfig
	}
	seenAgents := make(map[string]struct{}, len(skills.Agents))
	for _, policy := range skills.Agents {
		agent, exists := agents[policy.AgentID]
		if !exists || agent.Default {
			return ErrInvalidRuntimeConfig
		}
		if _, duplicate := seenAgents[policy.AgentID]; duplicate {
			return ErrInvalidRuntimeConfig
		}
		seenAgents[policy.AgentID] = struct{}{}
		seenSkills := make(map[string]struct{}, len(policy.Allowed))
		for _, grant := range policy.Allowed {
			if !validRuntimeSkillGrant(grant) {
				return ErrInvalidRuntimeConfig
			}
			switch grant.Source {
			case "system", "public", "private":
			default:
				return ErrInvalidRuntimeConfig
			}
			if _, duplicate := seenSkills[grant.Name]; duplicate {
				return ErrInvalidRuntimeConfig
			}
			seenSkills[grant.Name] = struct{}{}
		}
	}
	if len(seenAgents) != len(agents)-1 {
		return ErrInvalidRuntimeConfig
	}
	return nil
}

func validRuntimeSkillGrant(grant RuntimeSkillGrant) bool {
	if !podIDPattern.MatchString(grant.Name) || strings.TrimSpace(grant.SkillID) == "" ||
		!path.IsAbs(grant.RootPath) || grant.ScriptFiles == nil {
		return false
	}
	switch grant.EntryType {
	case "managed", "traditional-script", "traditional-prompt":
	default:
		return false
	}
	for _, file := range grant.ScriptFiles {
		cleaned := path.Clean(strings.TrimSpace(file))
		if cleaned == "." || path.IsAbs(cleaned) || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return false
		}
	}
	return grant.EntryType != "traditional-script" || len(grant.ScriptFiles) > 0
}

func validateRuntimeMappings(config RuntimeConfigV1, agents map[string]RuntimeAgent) error {
	if config.Guard.MainAgentID != "main" || config.Guard.QuarantineProfile != DefaultQuarantineProfile {
		return ErrInvalidRuntimeConfig
	}
	sessions := make(map[string]struct{}, len(config.SessionManager.Agents))
	for _, mapping := range config.SessionManager.Agents {
		if mapping.AgentID == "main" || mapping.Workspace == "" || mapping.StoreDirectory == "" {
			return ErrInvalidRuntimeConfig
		}
		agent, exists := agents[mapping.AgentID]
		if !exists || mapping.Workspace != agent.Workspace {
			return ErrInvalidRuntimeConfig
		}
		if _, duplicate := sessions[mapping.AgentID]; duplicate {
			return ErrInvalidRuntimeConfig
		}
		sessions[mapping.AgentID] = struct{}{}
	}
	if len(sessions) != len(agents)-1 {
		return ErrInvalidRuntimeConfig
	}
	return validateGuardProfiles(config.Guard.AgentProfiles, sessions, agents)
}

func validateGuardProfiles(
	profiles []RuntimeAgentProfile, sessions map[string]struct{}, agents map[string]RuntimeAgent,
) error {
	seen := make(map[string]struct{}, len(profiles))
	for _, mapping := range profiles {
		if mapping.Profile == "" || agents[mapping.AgentID].BrowserProfile != mapping.Profile {
			return ErrInvalidRuntimeConfig
		}
		if _, exists := sessions[mapping.AgentID]; !exists {
			return ErrInvalidRuntimeConfig
		}
		if _, duplicate := seen[mapping.AgentID]; duplicate {
			return ErrInvalidRuntimeConfig
		}
		seen[mapping.AgentID] = struct{}{}
	}
	if len(seen) != len(sessions) {
		return ErrInvalidRuntimeConfig
	}
	return nil
}

// Package runtimeconfig builds the versioned Pod runtime contract from control-plane data.
package runtimeconfig

import (
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"

	secretcrypto "github.com/Michaelxwb/muad-openclaw/console/backend/internal/crypto"
	"github.com/Michaelxwb/muad-openclaw/console/backend/internal/driver"
	"github.com/Michaelxwb/muad-openclaw/console/backend/internal/repo"
)

const (
	DefaultStateDirectory        = "/home/node/.openclaw"
	DefaultPublicSkillsDirectory = "/opt/openclaw-skills"
)

var ErrInvalidRuntimeSource = errors.New("runtimeconfig: invalid control-plane data")

// Source is the batched repository surface needed to build one Pod DTO.
type Source interface {
	GetPod(podID string) (repo.Pod, error)
	ListHumanUsersByPod(podID string, filter repo.HumanUserListFilter) ([]repo.HumanUser, int, error)
	ListIdentitiesByPod(podID string) ([]repo.UserIdentity, error)
	ListPlatformConfigs() ([]repo.PlatformConfig, error)
	ListLLMModelConfigs(filter repo.LLMModelConfigListFilter) ([]repo.LLMModelConfig, error)
	ResolveEffectiveSkills(
		humanUserID string, filter repo.EffectiveSkillFilter,
	) ([]repo.EffectiveSkill, int, error)
}

type Options struct {
	ConsoleInternalURL     string
	StateDirectory         string
	PublicSkillsDirectory  string
	MaxSkillConcurrency    int
	MaxBrowserConcurrency  int
	MaxLongTaskConcurrency int
	Locale                 string
	MediaMaxMb             int
}

type Result struct {
	Config        driver.RuntimeConfigV1
	CanonicalJSON []byte
	Hash          string
}

type Builder struct {
	source  Source
	cipher  *secretcrypto.Cipher
	options Options
}

type sourceData struct {
	pod                  repo.Pod
	users                []repo.HumanUser
	identities           []repo.UserIdentity
	platforms            []repo.PlatformConfig
	models               []repo.LLMModelConfig
	guidance             repo.AgentGuidance
	skillRequestLimit    int
	businessRequestRules []driver.RuntimeRequestRule
}

// GuidanceSource is implemented by Stores that expose admin-configured agent
// workspace guidance; builders fall back to renderer defaults when absent.
type GuidanceSource interface {
	GetAgentGuidance() (repo.AgentGuidance, error)
}

// ResourceLimitSource is implemented by Stores that expose global resource
// settings; builders without it fall back to the documented defaults.
type ResourceLimitSource interface {
	GetResourceGlobal() (repo.ResourceConfig, error)
}

type skillState struct {
	policies []driver.RuntimeAgentSkills
	filters  map[string][]string
}

func New(source Source, cipher *secretcrypto.Cipher, options Options) (*Builder, error) {
	if source == nil || cipher == nil || strings.TrimSpace(options.ConsoleInternalURL) == "" {
		return nil, ErrInvalidRuntimeSource
	}
	options.StateDirectory = valueOrDefault(options.StateDirectory, DefaultStateDirectory)
	options.PublicSkillsDirectory = valueOrDefault(options.PublicSkillsDirectory, DefaultPublicSkillsDirectory)
	if options.MaxSkillConcurrency <= 0 || options.MaxBrowserConcurrency <= 0 ||
		options.MaxLongTaskConcurrency <= 0 {
		return nil, ErrInvalidRuntimeSource
	}
	options.Locale = strings.TrimSpace(options.Locale)
	if options.Locale == "" {
		options.Locale = "zh"
	}
	if options.Locale != "zh" && options.Locale != "en" {
		return nil, ErrInvalidRuntimeSource
	}
	return &Builder{source: source, cipher: cipher, options: options}, nil
}

func (builder *Builder) Build(podID string) (Result, error) {
	data, err := builder.load(podID)
	if err != nil {
		return Result{}, err
	}
	users, err := selectRuntimeUsers(data.pod.PodID, data.users)
	if err != nil {
		return Result{}, err
	}
	channels, err := builder.buildChannels(data.pod)
	if err != nil {
		return Result{}, err
	}
	routes, links, err := buildRoutesAndLinks(users, data.identities, channels.Enabled)
	if err != nil {
		return Result{}, err
	}
	providers, models, err := builder.buildModels(data, users)
	if err != nil {
		return Result{}, err
	}
	skills, err := builder.buildSkillState(users)
	if err != nil {
		return Result{}, err
	}
	platforms, err := builder.buildPlatforms(data.platforms)
	if err != nil {
		return Result{}, err
	}
	config := builder.assemble(data.pod, users, routes, links, providers, models, platforms, channels, skills)
	config.Guidance = runtimeGuidance(data.guidance)
	config.Guard.SkillRequestLimit = data.skillRequestLimit
	config.Guard.BusinessRequestRules = data.businessRequestRules
	return finish(config)
}

func runtimeGuidance(g repo.AgentGuidance) driver.RuntimeGuidance {
	return driver.RuntimeGuidance{
		UserSkill:    strings.TrimSpace(g.UserSkill),
		Memory:       strings.TrimSpace(g.Memory),
		Main:         strings.TrimSpace(g.Main),
		GlobalPrompt: strings.TrimSpace(g.GlobalPrompt),
	}
}

func (builder *Builder) load(podID string) (sourceData, error) {
	pod, err := builder.source.GetPod(podID)
	if err != nil {
		return sourceData{}, err
	}
	users, _, err := builder.source.ListHumanUsersByPod(podID, repo.HumanUserListFilter{})
	if err != nil {
		return sourceData{}, err
	}
	identities, err := builder.source.ListIdentitiesByPod(podID)
	if err != nil {
		return sourceData{}, err
	}
	platforms, err := builder.source.ListPlatformConfigs()
	if err != nil {
		return sourceData{}, err
	}
	models, err := builder.source.ListLLMModelConfigs(repo.LLMModelConfigListFilter{})
	if err != nil {
		return sourceData{}, err
	}
	guidance := repo.AgentGuidance{}
	if source, ok := builder.source.(GuidanceSource); ok {
		if loaded, err := source.GetAgentGuidance(); err == nil {
			guidance = loaded
		}
	}
	skillRequestLimit, err := builder.loadSkillRequestLimit()
	if err != nil {
		return sourceData{}, err
	}
	businessRequestRules, err := builder.loadBusinessRequestRules()
	if err != nil {
		return sourceData{}, err
	}
	return sourceData{
		pod: pod, users: users, identities: identities,
		platforms: platforms, models: models, guidance: guidance,
		skillRequestLimit: skillRequestLimit, businessRequestRules: businessRequestRules,
	}, nil
}

// loadSkillRequestLimit reads the global request cap at build time so settings
// changes take effect on the next apply without restarting the console.
func (builder *Builder) loadSkillRequestLimit() (int, error) {
	source, ok := builder.source.(ResourceLimitSource)
	if !ok {
		return driver.DefaultSkillRequestLimit, nil
	}
	global, err := source.GetResourceGlobal()
	if errors.Is(err, repo.ErrNotFound) {
		return driver.DefaultSkillRequestLimit, nil
	}
	if err != nil {
		return 0, fmt.Errorf("load global resource config: %w", err)
	}
	return global.SkillRequestLimit, nil
}

// loadBusinessRequestRules reads the per-URL rules at build time so settings
// changes take effect on the next apply without restarting the console.
func (builder *Builder) loadBusinessRequestRules() ([]driver.RuntimeRequestRule, error) {
	source, ok := builder.source.(ResourceLimitSource)
	if !ok {
		return nil, nil
	}
	global, err := source.GetResourceGlobal()
	if errors.Is(err, repo.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("load global resource config: %w", err)
	}
	raw := strings.TrimSpace(global.BusinessRequestRules)
	if raw == "" {
		return nil, nil
	}
	var rules []driver.RuntimeRequestRule
	if err := json.Unmarshal([]byte(raw), &rules); err != nil {
		return nil, fmt.Errorf("parse business request rules: %w", err)
	}
	return rules, nil
}

func (builder *Builder) assemble(
	pod repo.Pod, users []repo.HumanUser, routes []driver.RuntimeRoute,
	links []driver.RuntimeIdentityLink, providers []driver.RuntimeProvider,
	models map[string]string, platforms []driver.RuntimePlatform,
	channels driver.RuntimeChannels, skills skillState,
) driver.RuntimeConfigV1 {
	agents := buildAgents(builder.options.StateDirectory, users, models, skills.filters)
	browser, sessions, guard := buildUserMappings(builder.options.StateDirectory, users)
	maxSkills := positiveOrDefault(pod.MaxSkillConcurrency, builder.options.MaxSkillConcurrency)
	maxBrowser := positiveOrDefault(pod.MaxBrowserConcurrency, builder.options.MaxBrowserConcurrency)
	maxLongTasks := positiveOrDefault(
		pod.MaxLongTaskConcurrency, builder.options.MaxLongTaskConcurrency,
	)
	return driver.RuntimeConfigV1{
		Version: driver.RuntimeConfigVersion, PodID: pod.PodID, Generation: pod.ConfigGeneration,
		ConsoleInternalURL: strings.TrimRight(builder.options.ConsoleInternalURL, "/"),
		ServiceTokenFile:   driver.PodServiceTokenPath,
		Locale:             builder.options.Locale,
		MediaMaxMb:         builder.options.MediaMaxMb,
		Concurrency: driver.RuntimeConcurrency{
			MaxSkills:                maxSkills,
			MaxBrowser:               maxBrowser,
			MaxLongTasksPerUserAgent: maxLongTasks,
		},
		Channels: channels,
		Agents:   agents, Routes: routes, IdentityLinks: links, Browser: browser,
		Providers: providers, Platforms: platforms,
		Skills: driver.RuntimeSkills{
			PublicDirectory: builder.options.PublicSkillsDirectory,
			PrivateRoot:     builder.options.StateDirectory,
			Agents:          skills.policies,
		},
		SessionManager: sessions, Guard: guard,
	}
}

func (builder *Builder) buildSkillState(
	users []repo.HumanUser,
) (skillState, error) {
	policies := make([]driver.RuntimeAgentSkills, 0, len(users))
	filters := make(map[string][]string, len(users))
	for _, user := range users {
		effective, _, err := builder.source.ResolveEffectiveSkills(user.HumanUserID, repo.EffectiveSkillFilter{})
		if err != nil {
			return skillState{}, err
		}
		filters[user.AgentID] = runtimeSkillFilters(effective)
		policies = append(policies, driver.RuntimeAgentSkills{
			AgentID: user.AgentID,
			Allowed: runtimeSkillGrants(
				effective, builder.options.StateDirectory,
				builder.options.PublicSkillsDirectory, user.AgentID,
			),
		})
	}
	return skillState{policies: policies, filters: filters}, nil
}

func runtimeSkillFilters(skills []repo.EffectiveSkill) []string {
	names := make([]string, 0, len(skills))
	for _, skill := range skills {
		if !skill.Effective || skill.Status != repo.EffectiveSkillStatusEffective {
			continue
		}
		names = append(names, skill.Name)
	}
	slices.Sort(names)
	return slices.Compact(names)
}

func runtimeSkillGrants(
	skills []repo.EffectiveSkill, stateRoot, publicRoot, agentID string,
) []driver.RuntimeSkillGrant {
	grants := make([]driver.RuntimeSkillGrant, 0, len(skills))
	for _, skill := range skills {
		if !skill.Effective || skill.Status != repo.EffectiveSkillStatusEffective {
			continue
		}
		grants = append(grants, driver.RuntimeSkillGrant{
			Name: skill.Name, Source: skill.EffectiveSource, SkillID: effectiveSkillID(skill),
			Version: skill.Version, EntryType: skill.EntryType,
			RootPath:    runtimeSkillRoot(stateRoot, publicRoot, agentID, skill),
			LongTask:    skill.LongTask,
			ScriptFiles: runtimeSkillScriptFiles(skill),
		})
	}
	slices.SortFunc(grants, func(left, right driver.RuntimeSkillGrant) int {
		return strings.Compare(left.Name, right.Name)
	})
	return grants
}

func runtimeSkillScriptFiles(skill repo.EffectiveSkill) []string {
	if skill.EntryType != repo.SkillEntryTraditionalScript {
		return []string{}
	}
	return copyStrings(skill.ScriptFiles)
}

func runtimeSkillRoot(
	stateRoot, publicRoot, agentID string, skill repo.EffectiveSkill,
) string {
	if skill.EffectiveSource == repo.SkillScopePrivate {
		return path.Join(stateRoot, "workspace-"+agentID, "skills", skill.Name)
	}
	return path.Join(publicRoot, skill.Name)
}

func effectiveSkillID(skill repo.EffectiveSkill) string {
	switch skill.EffectiveSource {
	case repo.SkillScopeSystem:
		return skill.SystemSkillID
	case repo.SkillScopePrivate:
		return skill.PrivateSkillID
	default:
		return skill.PublicSkillID
	}
}

func selectRuntimeUsers(podID string, input []repo.HumanUser) ([]repo.HumanUser, error) {
	users := make([]repo.HumanUser, 0, len(input))
	for _, user := range input {
		if user.PodID != podID {
			return nil, ErrInvalidRuntimeSource
		}
		switch user.Status {
		case repo.HumanUserStatusActive, repo.HumanUserStatusPending:
			users = append(users, user)
		case repo.HumanUserStatusDisabled, repo.HumanUserStatusDeleting:
		default:
			return nil, ErrInvalidRuntimeSource
		}
	}
	slices.SortFunc(users, func(left, right repo.HumanUser) int {
		return strings.Compare(left.AgentID, right.AgentID)
	})
	return users, nil
}

func buildAgents(
	state string, users []repo.HumanUser, models map[string]string, skillFilters map[string][]string,
) []driver.RuntimeAgent {
	agents := []driver.RuntimeAgent{{
		ID: "main", Default: true, Status: repo.HumanUserStatusActive,
		Workspace: path.Join(state, "workspace"), AgentDir: path.Join(state, "agents/main/agent"),
		Model: models["main"], Skills: []string{}, Tools: mainToolPolicy(),
	}}
	for _, user := range users {
		agents = append(agents, driver.RuntimeAgent{
			ID: user.AgentID, Status: user.Status,
			Workspace:      path.Join(state, "workspace-"+user.AgentID),
			AgentDir:       path.Join(state, "agents", user.AgentID, "agent"),
			BrowserProfile: user.BrowserProfile, Model: models[user.AgentID],
			Prompt: strings.TrimSpace(user.Prompt),
			Skills: copyStrings(skillFilters[user.AgentID]),
			Tools:  businessToolPolicy(),
		})
	}
	return agents
}

func copyStrings(values []string) []string {
	// append([]string(nil), 空values...) 会返回 nil 切片，导致
	// validateRuntimeAgents 的 agent.Skills == nil 校验失败；显式 make 保证非 nil。
	out := make([]string, len(values))
	copy(out, values)
	return out
}

func buildUserMappings(state string, users []repo.HumanUser) (
	driver.RuntimeBrowser, driver.RuntimeSessionManager, driver.RuntimeGuard,
) {
	browser := driver.RuntimeBrowser{
		DefaultProfile: driver.DefaultQuarantineProfile,
		Profiles: []driver.RuntimeBrowserProfile{{
			ID: driver.DefaultQuarantineProfile, Driver: "openclaw", CDPPort: driver.DefaultQuarantineCDPPort,
		}},
	}
	sessions := driver.RuntimeSessionManager{Agents: []driver.RuntimeSessionAgent{}}
	guard := driver.RuntimeGuard{
		MainAgentID: "main", QuarantineProfile: driver.DefaultQuarantineProfile,
		AgentProfiles: []driver.RuntimeAgentProfile{},
	}
	for _, user := range users {
		workspace := path.Join(state, "workspace-"+user.AgentID)
		browser.Profiles = append(browser.Profiles, driver.RuntimeBrowserProfile{
			ID: user.BrowserProfile, Driver: "openclaw", CDPPort: user.BrowserCDPPort,
		})
		sessions.Agents = append(sessions.Agents, driver.RuntimeSessionAgent{
			AgentID: user.AgentID, Workspace: workspace,
			StoreDirectory: path.Join(state, "agents", user.AgentID, "session-store"),
		})
		guard.AgentProfiles = append(guard.AgentProfiles, driver.RuntimeAgentProfile{
			AgentID: user.AgentID, Profile: user.BrowserProfile,
		})
	}
	return browser, sessions, guard
}

func mainToolPolicy() driver.RuntimeToolPolicy {
	return driver.RuntimeToolPolicy{
		Deny:          []string{"browser", "exec", "read", "write", "edit", "session_get_state"},
		WorkspaceOnly: true,
	}
}

func businessToolPolicy() driver.RuntimeToolPolicy {
	// "shell" is not a real OpenClaw tool name (bash/exec are); listing it makes
	// agents attempt a nonexistent tool and fail exec with an Exec failed.
	return driver.RuntimeToolPolicy{
		Allow: []string{
			"apply_patch", "bash", "browser", "edit", "exec",
			"process", "read", "session_get_state", "write",
		},
		WorkspaceOnly: true,
	}
}

func valueOrDefault(value, fallback string) string {
	if value = strings.TrimSpace(value); value != "" {
		return value
	}
	return fallback
}

func positiveOrDefault(value, fallback int) int {
	if value > 0 {
		return value
	}
	return fallback
}

func wrapInvalid(label string, err error) error {
	return fmt.Errorf("%w: %s: %v", ErrInvalidRuntimeSource, label, err)
}

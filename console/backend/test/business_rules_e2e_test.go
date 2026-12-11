package test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Michaelxwb/muad-openclaw/console/backend/internal/repo"
)

// S-05 [integration] 真实边界：设置页规则（SQLite + HTTP）→ runtimeconfig →
// Node renderer（真实实现）→ guard 审计归属草稿执行 → guard trace 注入环境变量
// → Python SDK（requests compat）→ 规则拦截第 N+1 个请求（exit 86）。
func TestDraftBusinessRuleBlocksThirdRequestEndToEnd(t *testing.T) {
	root, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatalf("resolve repository root: %v", err)
	}
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	sdkDir := filepath.Join(root, "tools", "muad-skill-sdk")
	check := exec.CommandContext(t.Context(), python, "-c", "import requests, muad_skill_http, muad_skill_http._rules")
	check.Env = append(os.Environ(), "PYTHONPATH="+sdkDir)
	if output, err := check.CombinedOutput(); err != nil {
		t.Skipf("skill SDK not importable: %v\n%s", err, output)
	}

	var hits int32
	business := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer business.Close()

	env := newTestEnv(t)
	createPodThroughAPI(t, env, testPodBody)
	alice := createTestHumanUser(t, env.store, "pod-a", "alice", repo.HumanUserStatusActive)
	createTestPlatform(t, env.store, "biz", "BIZ")
	if err := env.store.UpdatePlatformConfig("biz", "BIZ", business.URL, "", true); err != nil {
		t.Fatalf("configure platform: %v", err)
	}
	createSkillAsset(t, env.store, repo.SkillAsset{
		Name: "draft-rule-runner", Scope: repo.SkillScopePublic,
		SourcePath: "/opt/openclaw-skills/draft-rule-runner", ManifestHash: "sha256:draft-rule",
		PlatformsJSON: `["biz"]`,
	})
	if _, err := env.store.UpsertUserPlatformCredential(alice.HumanUserID, "biz", map[string]any{
		"apiKey": "test-key", "baseUrl": business.URL, "sessionMode": "storage_state",
	}); err != nil {
		t.Fatalf("configure credential: %v", err)
	}

	rr := env.do(http.MethodPut, "/api/v1/settings/resources",
		`{"businessRequestRules":[{"match":"glob","path":"/api/limited/*","limit":2}]}`)
	assertStatus(t, rr, http.StatusOK)

	guardConfig := renderGuardConfig(t, buildSettingsRuntime(t, env, "pod-a").CanonicalJSON)
	spoolRoot := t.TempDir()
	execEnv := draftExecutionEnv(t, root, guardConfig, spoolRoot)

	if got := execEnv["MUAD_SKILL_NAME"]; got != "draft-my-draft" {
		t.Fatalf("MUAD_SKILL_NAME = %q, want draft-my-draft: %+v", got, execEnv)
	}
	if !strings.Contains(execEnv["MUAD_URL_REQUEST_RULES"], "/api/limited/*") {
		t.Fatalf("MUAD_URL_REQUEST_RULES = %q", execEnv["MUAD_URL_REQUEST_RULES"])
	}
	if !strings.Contains(execEnv["MUAD_BUSINESS_HOSTS"], strings.TrimPrefix(business.URL, "http://")) {
		t.Fatalf("MUAD_BUSINESS_HOSTS = %q", execEnv["MUAD_BUSINESS_HOSTS"])
	}

	script := filepath.Join(t.TempDir(), "call_business.py")
	source := `import sys
import muad_skill_http.compat  # activates the requests instrumentation
import requests

for index in (1, 2, 3):
    requests.get(sys.argv[1] + "/api/limited/%d" % index, timeout=5)
`
	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatalf("write script: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, python, script, business.URL)
	command.Env = append(os.Environ(), "PYTHONPATH="+sdkDir)
	for key, value := range execEnv {
		command.Env = append(command.Env, key+"="+value)
	}
	output, err := command.CombinedOutput()
	exitErr, ok := err.(*exec.ExitError)
	if !ok || exitErr.ExitCode() != 86 {
		t.Fatalf("draft run must terminate with exit 86, got %v\n%s", err, output)
	}
	if got := atomic.LoadInt32(&hits); got != 2 {
		t.Fatalf("business server saw %d requests, want 2 (third blocked)", got)
	}

	spool, err := os.ReadFile(execEnv["MUAD_TRACE_SPOOL"])
	if err != nil {
		t.Fatalf("read spool: %v", err)
	}
	text := string(spool)
	if !strings.Contains(text, `"reason":"request_rule_limit"`) ||
		!strings.Contains(text, `"rule":"/api/limited/*"`) {
		t.Fatalf("spool lacks the rule abort record:\n%s", text)
	}
}

// draftExecutionEnv runs the real guard hooks for a draft exec under
// skill-staging and returns the environment the guard would inject.
func draftExecutionEnv(t *testing.T, root, guardConfig, spoolRoot string) map[string]string {
	t.Helper()
	harness := filepath.Join(t.TempDir(), "guard-env.mjs")
	source := `
const { pathToFileURL } = await import("node:url");
const root = process.env.MUAD_REPO;
const load = (rel) => import(pathToFileURL(root + rel).href);
const { parseGuardConfig } = await load("/tools/muad-runtime-guard/src/config.mjs");
const { createSkillTraceHooks } = await load("/tools/muad-runtime-guard/src/skill-trace.mjs");
const { createSkillAuditHooks } = await load("/tools/muad-runtime-guard/src/skill-audit-hooks.mjs");
const { createSkillTraceExecutions } = await load("/tools/muad-runtime-guard/src/skill-trace-executions.mjs");

const config = parseGuardConfig(JSON.parse(process.env.MUAD_GUARD_CONFIG));
if (!config.valid) throw new Error("guard config invalid");
const executions = createSkillTraceExecutions();
const client = { report: async () => ({ ok: true }) };
const audit = createSkillAuditHooks({ config, client, executions, now: Date.now });
const trace = createSkillTraceHooks({
  getConfig: () => config, executions, client, spoolRoot: process.env.MUAD_SPOOL_ROOT,
  matchExec: (event, ctx) => audit.matchExec(event, ctx),
});
const ctx = { agentId: "alice", sessionKey: "agent:alice:wecom:direct:user", runId: "run-e2e" };
const draftRoot = config.skillAuditGrants.find((grant) => grant.draft === true)?.rootPath;
if (!draftRoot) throw new Error("no draft grant rendered");
const params = { command: "python3 " + draftRoot + "/my-draft/run.py" };
// Real order: resolve_exec_env (prepareBeforeToolCallParams) first and without
// runId, then before_tool_call. The first exec must still get its env.
const env = await trace.resolveExecEnv({ toolName: "exec", sessionKey: ctx.sessionKey, params }, ctx);
if (!env) throw new Error("guard did not inject an execution env");
await audit.beforeToolCall({ runId: "run-e2e", toolName: "exec", sessionKey: ctx.sessionKey, params }, ctx);
const envWithRun = await trace.resolveExecEnv({
  toolName: "exec", runId: "run-e2e", sessionKey: ctx.sessionKey,
}, ctx);
if (!envWithRun || envWithRun.MUAD_EXECUTION_ID !== env.MUAD_EXECUTION_ID) {
  throw new Error("before_tool_call registered a second execution for the same run");
}
await new Promise((resolve) => setTimeout(resolve, 20));
process.stdout.write(JSON.stringify(env));
`
	if err := os.WriteFile(harness, []byte(source), 0o600); err != nil {
		t.Fatalf("write harness: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", harness)
	command.Env = append(os.Environ(),
		"MUAD_REPO="+root,
		"MUAD_GUARD_CONFIG="+guardConfig,
		"MUAD_SPOOL_ROOT="+spoolRoot,
	)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("guard harness failed: %v\n%s", err, output)
	}
	var result map[string]string
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode guard env: %v\n%s", err, output)
	}
	return result
}

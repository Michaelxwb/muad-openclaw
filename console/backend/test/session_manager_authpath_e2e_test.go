package test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Michaelxwb/muad-openclaw/console/backend/internal/repo"
)

// S-04 [integration] 真实边界：Console 平台 authPath（SQLite + HTTP API）→ 内部
// resolver（真实 HTTP）→ session-manager（Node 真实实现）→ MSSW 登录（签名校验）。
// 覆盖管理员只改平台配置、用户凭据仍写 /gateway/... 的场景，以及清空 authPath 后的回退。
func TestSessionManagerAuthPathDrivesMSSWLoginEndToEnd(t *testing.T) {
	dist, err := filepath.Abs(filepath.Join("..", "..", "..", "tools", "session-manager", "dist", "index.js"))
	if err != nil {
		t.Fatalf("resolve dist path: %v", err)
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	if _, err := os.Stat(dist); err != nil {
		t.Skip("session-manager dist missing: run npm run build in tools/session-manager")
	}

	env := newTestEnv(t)
	podToken := createPodWithToken(t, env, "pod-a")
	alice := createTestHumanUser(t, env.store, "pod-a", "alice", repo.HumanUserStatusActive)
	mssw := startFakeMSSW(t)
	createTestPlatform(t, env.store, "mssw", "MSSW")
	createSkillAsset(t, env.store, repo.SkillAsset{
		Name: "mssw-query", Scope: repo.SkillScopePublic,
		SourcePath: "/opt/openclaw-skills/mssw-query", ManifestHash: "sha256:mssw-query",
		PlatformsJSON: `["mssw"]`,
	})
	if _, err := env.store.UpsertUserPlatformCredential(alice.HumanUserID, "mssw", map[string]any{
		"ak": "test-ak", "sk": msswSK, "baseUrl": mssw.baseURL,
		// The per-user credential keeps the legacy gateway entry untouched.
		"sessionEndpoint": "/gateway/mss-auth-acl-service/v1/certification/login_agent",
		"csrfEnabled":     true,
	}); err != nil {
		t.Fatalf("configure credential: %v", err)
	}

	server := httptest.NewServer(env.h)
	defer server.Close()

	t.Run("platform authPath wins", func(t *testing.T) {
		rr := env.do(http.MethodPatch, "/api/v1/platforms/mssw",
			`{"authPath":"/mss-auth-acl-service/v1/certification/login_agent"}`)
		assertStatus(t, rr, http.StatusOK)

		runSessionManager(t, server.URL, podToken, dist)
		login, csrfPath, cookie := mssw.lastLogin()
		if login != "/mss-auth-acl-service/v1/certification/login_agent" {
			t.Fatalf("login path = %q", login)
		}
		if csrfPath != "/mss-auth-acl-service/v1/certification/get_token" {
			t.Fatalf("csrf path = %q", csrfPath)
		}
		if cookie != fakeCSRFCookie {
			t.Fatalf("csrf header = %q", cookie)
		}
		if bad := mssw.badSignatureCount(); bad != 0 {
			t.Fatalf("%d login(s) failed signature verification", bad)
		}
	})

	t.Run("empty authPath falls back to the credential", func(t *testing.T) {
		rr := env.do(http.MethodPatch, "/api/v1/platforms/mssw", `{"authPath":""}`)
		assertStatus(t, rr, http.StatusOK)

		runSessionManager(t, server.URL, podToken, dist)
		login, csrfPath, _ := mssw.lastLogin()
		if login != "/gateway/mss-auth-acl-service/v1/certification/login_agent" {
			t.Fatalf("fallback login path = %q", login)
		}
		if csrfPath != "/v1/certification/get_token" {
			t.Fatalf("fallback csrf path = %q", csrfPath)
		}
		if bad := mssw.badSignatureCount(); bad != 0 {
			t.Fatalf("%d login(s) failed signature verification", bad)
		}
	})
}

// runSessionManager drives the real session-manager against the Console resolver
// with a fresh state root so every call performs a login.
func runSessionManager(t *testing.T, consoleURL, podToken, dist string) {
	t.Helper()
	script := filepath.Join(t.TempDir(), "get-state.mjs")
	source := `
const { pathToFileURL } = await import("node:url");
const { ResolverClient, SessionService, SessionStore } =
  await import(pathToFileURL(process.env.MUAD_SM_DIST).href);
const resolver = new ResolverClient({
  baseURL: process.env.MUAD_CONSOLE_URL,
  readToken: async () => process.env.MUAD_POD_TOKEN,
});
const service = new SessionService(resolver, {
  store: new SessionStore({ rootDir: process.env.MUAD_STATE_ROOT }),
});
const result = await service.getState(
  { agentId: "alice", sessionKey: "agent:alice:wecom:alice" }, "mssw-query",
);
process.stdout.write(JSON.stringify({
  status: result.status, source: result.source,
  platforms: result.platforms.map((entry) => ({ platform: entry.platform, source: entry.source })),
}) + "\n");
`
	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatalf("write script: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", script)
	command.Env = append(os.Environ(),
		"MUAD_SM_DIST="+dist,
		"MUAD_CONSOLE_URL="+consoleURL,
		"MUAD_POD_TOKEN="+podToken,
		"MUAD_STATE_ROOT="+t.TempDir(),
	)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("session-manager failed: %v\n%s", err, output)
	}
	var result struct {
		Status    string `json:"status"`
		Source    string `json:"source"`
		Platforms []struct {
			Platform string `json:"platform"`
			Source   string `json:"source"`
		} `json:"platforms"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode session-manager output: %v\n%s", err, output)
	}
	if result.Status != "ready" || result.Source != "refresh" || len(result.Platforms) != 1 ||
		result.Platforms[0].Platform != "mssw" {
		t.Fatalf("unexpected session state: %+v", result)
	}
}

const (
	msswSK              = "secret-sk-value"
	fakeCSRFCookie      = "e2e-csrf"
	fakeMSSWLoginPath   = "/v1/certification/login_agent"
	fakeMSSWServicePath = "mss-auth-acl-service"
)

type fakeMSSWState struct {
	baseURL   string
	mu        sync.Mutex
	logins    []fakeMSSWLogin
	csrfPaths []string
	badSign   int
}

type fakeMSSWLogin struct {
	path  string
	csrf  string
	valid bool
}

func startFakeMSSW(t *testing.T) *fakeMSSWState {
	t.Helper()
	state := &fakeMSSWState{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/certification/get_token"):
			state.mu.Lock()
			state.csrfPaths = append(state.csrfPaths, r.URL.Path)
			state.mu.Unlock()
			w.Header().Set("Set-Cookie", "csrf_token="+fakeCSRFCookie+"; Path=/; HttpOnly")
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/certification/login_agent"):
			valid := verifyMSSWSignature(r)
			state.mu.Lock()
			if !valid {
				state.badSign++
			}
			state.logins = append(state.logins, fakeMSSWLogin{
				path: r.URL.Path, csrf: r.Header.Get("x-csrftoken"), valid: valid,
			})
			state.mu.Unlock()
			if !valid {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"code":9348,"msg":"signature invalid"}`))
				return
			}
			w.Header().Set("Set-Cookie", "soc-token=e2e-jwt; Path=/; HttpOnly")
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	state.baseURL = server.URL
	return state
}

func (state *fakeMSSWState) lastLogin() (path, csrfPath, csrf string) {
	state.mu.Lock()
	defer state.mu.Unlock()
	if len(state.logins) == 0 || len(state.csrfPaths) == 0 {
		return "", "", ""
	}
	login := state.logins[len(state.logins)-1]
	return login.path, state.csrfPaths[len(state.csrfPaths)-1], login.csrf
}

func (state *fakeMSSWState) badSignatureCount() int {
	state.mu.Lock()
	defer state.mu.Unlock()
	return state.badSign
}

// verifyMSSWSignature mirrors the adapter's canonical request: the signature
// covers the path with the /gateway/<service> or /<service> entry stripped.
func verifyMSSWSignature(r *http.Request) bool {
	signPath := r.URL.Path
	if rest, ok := strings.CutPrefix(signPath, "/gateway/"+fakeMSSWServicePath); ok {
		signPath = rest
	} else if rest, ok := strings.CutPrefix(signPath, "/"+fakeMSSWServicePath); ok {
		signPath = rest
	}
	fields := map[string]string{}
	for _, part := range strings.Split(r.Header.Get("Authorization"), ",") {
		key, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if ok {
			fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
		}
	}
	ts := fields["sign-date"]
	signature := strings.ToUpper(fields["Signature"])
	if ts == "" || signature == "" || fields["SignedHeaders"] != "content-type;sign-date" {
		return false
	}
	signed := map[string]string{"content-type": "application/json", "sign-date": ts}
	keys := make([]string, 0, len(signed))
	for key := range signed {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var canonical strings.Builder
	canonical.WriteString("POST\n" + signPath + "\n")
	if query := r.URL.RawQuery; query != "" {
		canonical.WriteString(query + "\n")
	}
	for _, key := range keys {
		canonical.WriteString(key + ":" + signed[key] + "\n")
	}
	canonical.WriteString(strings.Join(keys, ";"))
	signStr := "HMAC-SHA256\n" + ts + "\n" + sha256Upper(canonical.String())
	mac := hmac.New(sha256.New, []byte(msswSK))
	mac.Write([]byte(signStr))
	return hmac.Equal([]byte(strings.ToUpper(hex.EncodeToString(mac.Sum(nil)))), []byte(signature))
}

func sha256Upper(value string) string {
	sum := sha256.Sum256([]byte(value))
	return strings.ToUpper(hex.EncodeToString(sum[:]))
}

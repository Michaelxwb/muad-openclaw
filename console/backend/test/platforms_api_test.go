package test

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"testing"

	"github.com/Michaelxwb/muad-openclaw/console/backend/internal/errcode"
	"github.com/Michaelxwb/muad-openclaw/console/backend/internal/repo"
)

type platformAPIView struct {
	Platform    string `json:"platform"`
	DisplayName string `json:"displayName"`
	AuthPath    string `json:"authPath"`
	Enabled     bool   `json:"enabled"`
}

func TestPlatformAPI_ListAndPatchReconcilesAllPods(t *testing.T) {
	e := newTestEnv(t)
	createPodThroughAPI(t, e, testPodBody)
	createPodThroughAPI(t, e, strings.ReplaceAll(testPodBody, "pod-a", "pod-b"))
	createTestPlatform(t, e.store, "xdr", "XDR")
	e.reconcile.podIDs = nil
	body := `{"displayName":"XDR Platform"}`
	rr := e.do(http.MethodPatch, "/api/v1/platforms/xdr", body)
	assertStatus(t, rr, http.StatusOK)
	view := decodeAPIData[platformAPIView](t, rr.Body.Bytes())
	if view.DisplayName != "XDR Platform" || !view.Enabled {
		t.Fatalf("unexpected platform view: %+v", view)
	}
	sort.Strings(e.reconcile.podIDs)
	if strings.Join(e.reconcile.podIDs, ",") != "pod-a,pod-b" {
		t.Fatalf("platform reconcile queue = %v", e.reconcile.podIDs)
	}
	for _, podID := range []string{"pod-a", "pod-b"} {
		pod, _ := e.store.GetPod(podID)
		if pod.ConfigGeneration != 2 {
			t.Fatalf("Pod %s generation = %d", podID, pod.ConfigGeneration)
		}
	}
	assertIdempotentPlatformPatch(t, e, body)
}

func TestPlatformAPI_EmptyByDefaultAndRejectsDuplicates(t *testing.T) {
	e := newTestEnv(t)
	rr := e.do(http.MethodGet, "/api/v1/platforms", "")
	assertStatus(t, rr, http.StatusOK)
	list := decodeAPIData[struct {
		Items []platformAPIView `json:"items"`
		Total int               `json:"total"`
	}](t, rr.Body.Bytes())
	if list.Total != 0 || len(list.Items) != 0 {
		t.Fatalf("platform list = %+v", list)
	}
	rr = e.do(http.MethodPost, "/api/v1/platforms", `{"platform":"xdr","displayName":"XDR"}`)
	assertStatus(t, rr, http.StatusCreated)
	rr = e.do(http.MethodPost, "/api/v1/platforms", `{"platform":"xdr","displayName":"Duplicate"}`)
	assertStatus(t, rr, http.StatusConflict)
	rr = e.do(http.MethodGet, "/api/v1/platforms", "")
	assertStatus(t, rr, http.StatusOK)
	list = decodeAPIData[struct {
		Items []platformAPIView `json:"items"`
		Total int               `json:"total"`
	}](t, rr.Body.Bytes())
	if list.Total != 1 || len(list.Items) != 1 {
		t.Fatalf("platform list = %+v", list)
	}
}

func TestPlatformAPI_ValidationIncludesDetail(t *testing.T) {
	e := newTestEnv(t)

	rr := e.do(http.MethodPost, "/api/v1/platforms",
		`{"platform":"XDR","displayName":"XDR"}`)
	assertAPIError(t, rr, errcode.InvalidPlatform, "platform 必须")

	rr = e.do(http.MethodPost, "/api/v1/platforms",
		`{"platform":"xdr","displayName":"   "}`)
	assertAPIError(t, rr, errcode.InvalidPlatformDisplayName, "displayName")

	createTestPlatform(t, e.store, "xdr", "XDR")
	rr = e.do(http.MethodPatch, "/api/v1/platforms/xdr", `{"displayName":"   "}`)
	assertAPIError(t, rr, errcode.InvalidPlatformDisplayName, "displayName")
}

func assertIdempotentPlatformPatch(t *testing.T, e *testEnv, body string) {
	t.Helper()
	e.reconcile.podIDs = nil
	before, _ := e.store.GetPod("pod-a")
	rr := e.do(http.MethodPatch, "/api/v1/platforms/xdr", body)
	assertStatus(t, rr, http.StatusOK)
	after, _ := e.store.GetPod("pod-a")
	if after.ConfigGeneration != before.ConfigGeneration || len(e.reconcile.podIDs) != 0 {
		t.Fatalf("idempotent patch changed generation: %d -> %d queue=%v",
			before.ConfigGeneration, after.ConfigGeneration, e.reconcile.podIDs)
	}
}

func TestPlatformAPI_DisableIsAuditedAndInvalidatesResolver(t *testing.T) {
	e, user := createDirectHumanUser(t)
	putCredential(t, e, user.HumanUserID, "xdr", "xdr-key")
	rr := e.do(http.MethodPatch, "/api/v1/platforms/xdr", `{"enabled":false}`)
	assertStatus(t, rr, http.StatusOK)
	_, err := e.store.ResolveUserPlatformCredential(user.HumanUserID, "xdr")
	if err != repo.ErrPlatformDisabled {
		t.Fatalf("disabled resolver error = %v", err)
	}
	entries, total, err := e.store.QueryAuditFiltered(repo.AuditFilter{
		Action: "platform_config.disable", Target: "xdr", Limit: 10,
	})
	if err != nil || total != 1 || len(entries) != 1 {
		t.Fatalf("platform disable audit = %+v/%d, %v", entries, total, err)
	}
}

func TestPlatformAPI_DeleteRemovesConfigAndReconcilesPods(t *testing.T) {
	e, user := createDirectHumanUser(t)
	putCredential(t, e, user.HumanUserID, "xdr", "xdr-key")
	e.reconcile.podIDs = nil

	rr := e.do(http.MethodDelete, "/api/v1/platforms/xdr", "")
	assertStatus(t, rr, http.StatusOK)
	response := decodeAPIData[struct {
		Platform       string   `json:"platform"`
		Deleted        bool     `json:"deleted"`
		AffectedPodIDs []string `json:"affectedPodIds"`
	}](t, rr.Body.Bytes())
	if response.Platform != "xdr" || !response.Deleted || len(response.AffectedPodIDs) != 1 {
		t.Fatalf("delete response = %+v", response)
	}
	if _, err := e.store.GetPlatformConfig("xdr"); err != repo.ErrNotFound {
		t.Fatalf("deleted platform error = %v, want ErrNotFound", err)
	}
	summaries, err := e.store.ListUserPlatformCredentials(user.HumanUserID)
	if err != nil || len(summaries) != 0 {
		t.Fatalf("credentials after platform delete = %+v, %v", summaries, err)
	}
	entries, total, err := e.store.QueryAuditFiltered(repo.AuditFilter{
		Action: "platform_config.delete", Target: "xdr", Limit: 10,
	})
	if err != nil || total != 1 || len(entries) != 1 {
		t.Fatalf("platform delete audit = %+v/%d, %v", entries, total, err)
	}
}

// The administrator edits the login entry once on the platform; every user
// credential keeps its /gateway/... sessionEndpoint untouched.
func TestPlatformAPI_AuthPathOverridesUserSessionEndpoint(t *testing.T) {
	e := newTestEnv(t)
	token := createPodWithToken(t, e, "pod-a")
	alice := createTestHumanUser(t, e.store, "pod-a", "alice", repo.HumanUserStatusActive)
	configureResolverPlatform(t, e, alice.HumanUserID, "xdr-secret-key")

	const authPath = "/mss-auth-acl-service/v1/certification/login_agent"
	rr := e.do(http.MethodPatch, "/api/v1/platforms/xdr", `{"authPath":"`+authPath+`"}`)
	assertStatus(t, rr, http.StatusOK)
	if view := decodeAPIData[platformAPIView](t, rr.Body.Bytes()); view.AuthPath != authPath {
		t.Fatalf("authPath view = %q", view.AuthPath)
	}
	if resolved := resolveAuthPath(t, e, token); resolved != authPath {
		t.Fatalf("resolver authPath = %q", resolved)
	}

	rr = e.do(http.MethodPatch, "/api/v1/platforms/xdr", `{"authPath":"mss-auth-acl-service/x"}`)
	assertAPIError(t, rr, errcode.InvalidPlatformConfig, "authPath")

	// A backslash makes new URL() resolve to another origin in the adapter, so
	// the API must refuse it before it reaches the runtime.
	rr = e.do(http.MethodPatch, "/api/v1/platforms/xdr", `{"authPath":"/mss-auth-acl-service\\evil.example/x"}`)
	assertAPIError(t, rr, errcode.InvalidPlatformConfig, "authPath")

	rr = e.do(http.MethodPatch, "/api/v1/platforms/xdr", `{"authPath":""}`)
	assertStatus(t, rr, http.StatusOK)
	if resolved := resolveAuthPath(t, e, token); resolved != "" {
		t.Fatalf("cleared authPath should fall back to the credential, got %q", resolved)
	}
}

func resolveAuthPath(t *testing.T, e *testEnv, token string) string {
	t.Helper()
	rr := doInternalResolve(e, token, resolveBody)
	if rr.Code != http.StatusOK {
		t.Fatalf("resolve = %d: %s", rr.Code, rr.Body.String())
	}
	var payload struct {
		Data struct {
			Platforms []resolvedPlatformCredentialFixture `json:"platforms"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &payload); err != nil || len(payload.Data.Platforms) != 1 {
		t.Fatalf("decode resolve response: %v; body=%s", err, rr.Body.String())
	}
	return payload.Data.Platforms[0].AuthPath
}

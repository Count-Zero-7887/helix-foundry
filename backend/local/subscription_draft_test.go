package local

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/helixdb/helix-foundry/backend/agent"
	"github.com/helixdb/helix-foundry/backend/store/model"
	"github.com/helixdb/helix-foundry/backend/subscriptiondraft"
)

func TestDraftClaimRequiresPairedHostBearer(t *testing.T) {
	h := newAgentHostHandler(nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h.registerDraft(subscriptiondraft.New())
	for _, token := range []string{"", "site-token", "hxr_turn", "hxd_generation"} {
		for _, route := range []string{"/claim", "/jobs/known/active", "/jobs/known/finish"} {
			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodPost, "/agent-host/draft"+route, nil)
			r.Header.Set("Authorization", "Bearer "+token)
			h.ServeHTTP(w, r)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("route %s status %d", route, w.Code)
			}
		}
	}
}
func TestDraftNeedsSignedInSupportedCodexSubscription(t *testing.T) {
	codex := model.FoundryAgentRuntimeCodex
	account := agent.HostAccount{Runtime: codex, Version: agent.MinCodexVersion, State: agent.AccountSignedIn, Subscription: "Plus"}
	host := agent.Host{Runtimes: []model.FoundryAgentRuntime{codex}, Accounts: []agent.HostAccount{account}}
	if !subscriptionHost(host) {
		t.Fatal("signed-in subscription rejected")
	}
	for _, change := range []func(*agent.HostAccount){func(a *agent.HostAccount) { a.State = agent.AccountSignedOut }, func(a *agent.HostAccount) { a.Subscription = "" }, func(a *agent.HostAccount) { a.Version = "0.1.0" }, func(a *agent.HostAccount) { a.Runtime = model.FoundryAgentRuntimeClaudeCode }} {
		a := account
		change(&a)
		host.Accounts = []agent.HostAccount{a}
		if subscriptionHost(host) {
			t.Fatal("ineligible account accepted")
		}
	}
	host.Accounts = []agent.HostAccount{account}
	host.Runtimes = nil
	if subscriptionHost(host) {
		t.Fatal("unoffered runtime accepted")
	}
}

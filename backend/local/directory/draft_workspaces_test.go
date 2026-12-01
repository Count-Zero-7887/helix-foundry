package directory_test

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/helixdb/helix-foundry/backend/agent"
	"github.com/helixdb/helix-foundry/backend/config"
	"github.com/helixdb/helix-foundry/backend/local"
	"github.com/helixdb/helix-foundry/backend/store/model"
	"github.com/helixdb/helix-foundry/backend/subscriptiondraft"
	"github.com/stretchr/testify/require"
)

// Use the same token, directory lookup, workspace consent and integration
// middleware as the installed helper. All data is from the temporary test DB.
func TestOnlyPairedSubscriptionCanAdvertiseConfirmedLiveWorkspaces(t *testing.T) {
	st := needHosts(t)
	ctx := asOwner(t, st)
	svc := newService(st, "")
	codex := model.FoundryAgentRuntimeCodex
	yes := createWorkspace(t, ctx, svc, "confirmed").GetId()
	other := createWorkspace(t, ctx, svc, "other").GetId()
	deleted := createWorkspace(t, ctx, svc, "deleted").GetId()
	b := subscriptiondraft.New()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	handler := local.IntegrationHandler(nil, st, nil, config.DocumentsConfig{}, false, "http://localhost", &agent.Hosts{}, logger, b)
	post := func(path, token, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "http://localhost"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	claim := func(token string) int { return post("/agent-host/draft/claim", token, "{}").Code }
	host, token := pair(t, st, "fixture helper")
	require.Equal(t, 403, claim(token), "Claude-only paired host")
	runtimes := []model.FoundryAgentRuntime{codex}
	_, err := st.SeeAgentHost(ctx, host.ID, runtimes, "1.0", []agent.HostAccount{{Runtime: codex, State: agent.AccountSignedIn, Version: agent.MinCodexVersion, Subscription: "plus"}})
	require.NoError(t, err)
	require.Equal(t, 403, claim(token), "workspace consent missing")
	require.False(t, b.Available(yes))
	for _, ws := range []string{yes, deleted} {
		_, err = st.SetAgentRuntime(ctx, ws, model.FoundryAgentRuntimeAPI, true, nil)
		require.NoError(t, err)
	}
	_, err = testDB.Exec(`UPDATE workspaces SET deleted_at=NOW() WHERE id=?`, deleted)
	require.NoError(t, err)
	require.Equal(t, 204, claim(token))
	require.True(t, b.Available(yes))
	require.False(t, b.Available(other))
	require.False(t, b.Available(deleted))
	// The engine uses its per-run bearer, and only the claimed helper can post
	// the resulting message to the paired-host endpoint.
	capability, closeRun, err := b.Open(ctx, yes, "synthetic")
	require.NoError(t, err)
	defer closeRun()
	enginePath := subscriptiondraft.Path + "/chat/completions"
	require.Equal(t, 401, post(enginePath, token, "{}").Code)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- post(enginePath, capability, `{"model":"chatgpt-subscription","messages":[{"role":"user","content":"test graph"}]}`)
	}()
	var job subscriptiondraft.Job
	require.Eventually(t, func() bool {
		w := post("/agent-host/draft/claim", token, "{}")
		return w.Code == 200 && json.Unmarshal(w.Body.Bytes(), &job) == nil
	}, time.Second, 5*time.Millisecond)
	require.Equal(t, yes, job.Workspace)
	require.Equal(t, "synthetic", job.Generation)
	route := "/agent-host/draft/jobs/" + job.ID
	require.Equal(t, 204, post(route+"/active", token, "{}").Code)
	require.Equal(t, 401, post(route+"/finish", capability, "{}").Code)
	require.Equal(t, 204, post(route+"/finish", token, `{"message":{"content":"sample graph"}}`).Code)
	response := <-done
	require.Equal(t, 200, response.Code)
	require.Contains(t, response.Body.String(), `"content":"sample graph"`)
	require.Equal(t, 410, post(route+"/active", token, "{}").Code)
	_, err = st.RevokeAgentHost(ctx, host.ID)
	require.NoError(t, err)
	require.Equal(t, 401, claim(token), "revoked hxh bearer")
}

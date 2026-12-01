package ontologyagent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	agentv1 "github.com/helixdb/helix-foundry/backend/pb/gen/go/ontology_agent/v1"
)

func TestGenerationSubscriptionRoute(t *testing.T) {
	gen := generation()
	gen.Input.DraftRuntime = "codex"
	capability := "test-generation-capability"
	for _, tc := range []struct {
		name                                                    string
		allowPrivate, supported, configured, noSources, unknown bool
	}{
		{name: "complete", allowPrivate: true, supported: true, configured: true},
		{name: "failed after open", allowPrivate: true, supported: true, configured: true, noSources: true},
		{name: "no local helper", allowPrivate: true, supported: true},
		{name: "public-only sidecar", supported: true, configured: true},
		{name: "incompatible sidecar", allowPrivate: true, configured: true},
		{name: "unknown runtime", allowPrivate: true, supported: true, configured: true, unknown: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, respond(`"done"`))
			testGen := *gen
			if tc.unknown {
				testGen.Input.DraftRuntime = "unknown"
			}
			info := &agentv1.GetInfoResponse{ContractVersion: ContractVersion, PrivateModelHosts: tc.allowPrivate}
			if tc.supported {
				info.Providers = []string{string(KindOpenAICompatible)}
			}
			h.agent.setInfo(info, nil)
			opened, released := 0, 0
			if tc.configured {
				h.generator.Subscription = &SubscriptionDrafts{
					Model: "chatgpt-subscription", BaseURL: "http://127.0.0.1:9876/subscription-draft/v1",
					Open: func(_ context.Context, workspace, id string) (string, func(), error) {
						if workspace != gen.WorkspaceID || id != gen.ID {
							t.Fatalf("wrong scope: %s %s", workspace, id)
						}
						opened++
						return capability, func() { released++ }, nil
					},
				}
			}
			if tc.noSources {
				testGen.Input.Tables = nil
			}
			_, err := h.generator.Run(context.Background(), &testGen)
			wantOpen := 0
			if tc.configured && tc.supported && tc.allowPrivate && !tc.unknown {
				wantOpen = 1
			}
			if opened != wantOpen || released != wantOpen || len(h.ai.providers) != 0 {
				t.Fatalf("open %d, release %d, workspace provider resolutions %d", opened, released, len(h.ai.providers))
			}
			if wantOpen == 0 || tc.noSources {
				if err == nil || !asFailure(t, err).Permanent || len(h.agent.calls()) != 0 {
					t.Fatalf("unexpected turn or failure: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			raw := h.agent.calls()[0]
			var body struct {
				Models struct {
					Draft, Extract, Verify struct{ Name string }
					Endpoint               struct {
						Provider map[string]struct {
							BaseURL string `json:"base_url"`
							API     string
						}
					}
				}
			}
			if err := json.Unmarshal([]byte(raw), &body); err != nil {
				t.Fatal(err)
			}
			provider := body.Models.Endpoint.Provider["openai_compatible"]
			if strings.Contains(raw, capability) || provider.BaseURL != h.generator.Subscription.BaseURL || provider.API != "chat_completions" ||
				body.Models.Draft.Name != "chatgpt-subscription" || body.Models.Extract.Name != body.Models.Draft.Name || body.Models.Verify.Name != body.Models.Draft.Name ||
				len(h.agent.keys) != 1 || len(h.agent.keys[0]) != 1 || h.agent.keys[0][0] != capability {
				t.Fatal("turn did not use the expected helper for each role with metadata-only credentials")
			}
		})
	}
}

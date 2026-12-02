package foundryaskworker

import (
	"context"
	"errors"
	"strings"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/helixdb/helix-foundry/backend/access"
	"github.com/helixdb/helix-foundry/backend/ontologyagent"
	agentv1 "github.com/helixdb/helix-foundry/backend/pb/gen/go/ontology_agent/v1"
	"github.com/helixdb/helix-foundry/backend/store/model"
)

// Keep the full native question, read proxy, event stream, citations and result.
// The helper only replaces the model's inference endpoint.
func TestSubscriptionAsk(t *testing.T) {
	const pin = "gpt-6.2-astra"
	const key = "hxd_synthetic_ask_capability"
	const endpoint = "http://127.0.0.1:9876/subscription-draft/v1"
	success := strings.Replace(answeredResult, "0.031", "0", 1)
	for _, tc := range []struct {
		name               string
		wantOpen, wantCall bool
		errContains        string
	}{
		{name: "answer", wantOpen: true, wantCall: true},
		{name: "closed helper", errContains: "paired ChatGPT helper is unavailable"},
		{name: "unbound model", wantOpen: true, errContains: "needs an explicit model"},
		{name: "subscription alias", wantOpen: true, errContains: "needs an explicit model"},
		{name: "public engine", errContains: "cannot use a paired"},
		{name: "granted reader", errContains: "cannot use a paired"},
		{name: "no tool-compatible provider", errContains: "cannot use a paired"},
		{name: "previous attempt reached the model", errContains: "previous ChatGPT attempt was interrupted"},
		{name: "bad focus after open", wantOpen: true, errContains: "focus is not an entity"},
		{name: "model fails", wantOpen: true, wantCall: true, errContains: "paired ChatGPT helper reported"},
		{name: "connection lost after model starts", wantOpen: true, wantCall: true, errContains: "ChatGPT question was interrupted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			q := question(1)
			q.AskRuntime = "codex"
			h.task.runner.ai = nil // no subscription path can resolve the workspace provider
			h.agent.info.PrivateModelHosts = true
			h.agent.info.Providers = []string{string(ontologyagent.KindOpenAICompatible)}
			opened, released := 0, 0
			h.task.runner.subscription = &ontologyagent.SubscriptionDrafts{BaseURL: endpoint, OpenAsk: func(_ context.Context, ws, id string) (string, string, func(), error) {
				if ws != q.WorkspaceID || id != q.ID {
					t.Fatalf("wrong scope %q %q", ws, id)
				}
				if tc.name == "closed helper" {
					return "", "", nil, errors.New("unavailable")
				}
				opened++
				name := pin
				switch tc.name {
				case "unbound model":
					name = ""
				case "subscription alias":
					name = "chatgpt-subscription"
				}
				return name, key, func() { released++ }, nil
			}}
			result := success
			switch tc.name {
			case "public engine":
				h.agent.info.PrivateModelHosts = false
			case "granted reader":
				q.Grantee = &access.Principal{Kind: access.PrincipalUser, ID: "restricted"}
			case "no tool-compatible provider":
				h.agent.info.Providers = []string{"ollama"}
			case "previous attempt reached the model":
				q.LastSeq = 2
			case "bad focus after open":
				q.Focus = []byte(`{"id":"x","key":"x","type":"Customer"}`)
			case "model fails":
				result = strings.Replace(failedResult(ontologyagent.AskModelFailed), "0.004", "0", 1)
			}
			h.agent.ask = func(req string, stream agentv1.Agent_AskServer) error {
				if err := readThroughProxy(req); err != nil {
					return err
				}
				for _, event := range askEvents {
					event = strings.ReplaceAll(strings.ReplaceAll(event, "claude-sonnet-5-5", pin), "anthropic", "openai_compatible")
					if err := stream.Send(&agentv1.AskEvent{Kind: &agentv1.AskEvent_EventJson{EventJson: event}}); err != nil {
						return err
					}
					if tc.name == "connection lost after model starts" {
						return status.Error(codes.Internal, "interrupted")
					}
				}
				return stream.Send(&agentv1.AskEvent{Kind: &agentv1.AskEvent_ResultJson{ResultJson: result}})
			}
			out := h.run(t, q)
			if len(out) != 1 || (opened == 1) != tc.wantOpen || opened != released || (len(h.agent.calls()) == 1) != tc.wantCall {
				t.Fatalf("outcomes %d, opens %d, releases %d, calls %d", len(out), opened, released, len(h.agent.calls()))
			}
			o := out[0]
			if o.RetryAt != nil || o.Spend.USDMicros != 0 {
				t.Fatalf("extra inference or billed fallback: %+v", o)
			}
			if tc.errContains != "" {
				if o.Status != model.FoundryQuestionFailed || !strings.Contains(o.Error, tc.errContains) {
					t.Fatalf("outcome %+v", o)
				}
				return
			}
			if o.Status != model.FoundryQuestionAnswered || string(o.Result) != success || len(h.store.events) != len(askEvents) || !strings.Contains(string(h.store.events[0]), pin) {
				t.Fatalf("native result, model or citations changed: %+v", o)
			}
			raw := h.agent.calls()[0]
			req, models := decodeAsk(t, raw)
			spec := string(models)
			if req.Load != q.LoadID || int(req.Limits.MaxSteps) != h.task.cfg.MaxSteps || req.Helix.Token == "" {
				t.Fatal("the native question lost its load, limits or read-only graph capability")
			}
			if !strings.Contains(spec, pin) || !strings.Contains(spec, endpoint) || !strings.Contains(spec, `"price":"free"`) ||
				strings.Contains(raw, key) || len(h.agent.keys[0]) != 1 || h.agent.keys[0][0] != key {
				t.Fatalf("incorrect native subscription request: %s", spec)
			}
		})
	}
}

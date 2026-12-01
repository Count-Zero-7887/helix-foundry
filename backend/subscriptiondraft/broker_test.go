package subscriptiondraft

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const completionRequest = `{"model":"chatgpt-subscription","messages":[{"role":"user","content":"synthetic sample"}],"tools":[{"type":"function","function":{"name":"read_table","parameters":{"type":"object"}}}]}`
const toolResult = `{"message":{"content":null,"tool_calls":[{"id":"sample-call","type":"function","function":{"name":"read_table","arguments":"{\"table\":\"demo\"}"}}]},"usage":{"prompt_tokens":7,"completion_tokens":2}}`

var confirmed = []string{"workspace"}

func perform(ctx context.Context, b *Broker, token, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, Path+"/chat/completions", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	return w
}

func result(t *testing.T, body string) (r Result) {
	t.Helper()
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestIsolatedToolCallRoundTrip(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := New()
		if b.Available("workspace") {
			t.Fatal("unseen helper advertised")
		}
		token, closeRun, err := b.Open(t.Context(), "workspace", "generation")
		if err != nil {
			t.Fatal(err)
		}
		defer closeRun()
		if _, _, err = b.Open(t.Context(), "workspace", "generation"); err == nil {
			t.Fatal("duplicate run")
		}
		received := make(chan *httptest.ResponseRecorder, 1)
		go func() { received <- perform(t.Context(), b, token, completionRequest) }()
		synctest.Wait()
		if _, ok := b.Claim([]string{"other"}, "other-host"); ok {
			t.Fatal("cross-workspace claim")
		}
		var group sync.WaitGroup
		claims := make(chan string, 2)
		var claimed Job
		for _, host := range []string{"helper-a", "helper-b"} {
			group.Go(func() {
				if j, ok := b.Claim(confirmed, host); ok {
					claimed = j
					claims <- host
				}
			})
		}
		group.Wait()
		close(claims)
		if len(claims) != 1 || claimed.Workspace != "workspace" || claimed.Generation != "generation" || string(claimed.Request) != completionRequest {
			t.Fatal("claim must preserve exactly one original request")
		}
		host := <-claims
		if !b.Available("workspace") || !b.Active(confirmed, host, claimed.ID) || b.Active(confirmed, "other-host", claimed.ID) || b.Active(nil, host, claimed.ID) {
			t.Fatal("active claim scope")
		}
		good := result(t, toolResult)
		if b.Finish(confirmed, "other-host", claimed.ID, good) != ErrGone || b.Finish(nil, host, claimed.ID, good) != ErrGone {
			t.Fatal("foreign result")
		}
		invalid := result(t, strings.Replace(toolResult, "read_table", "undeclared", 1))
		if b.Finish(confirmed, host, claimed.ID, invalid) == nil {
			t.Fatal("undeclared tool accepted")
		}
		if err := b.Finish(confirmed, host, claimed.ID, good); err != nil {
			t.Fatal(err)
		}
		if b.Finish(confirmed, host, claimed.ID, good) != ErrGone {
			t.Fatal("duplicate result")
		}
		w := <-received
		if w.Code != 200 {
			t.Fatalf("completion status %d", w.Code)
		}
		var response struct {
			Choices []struct {
				Message struct {
					Role      string
					ToolCalls []toolCall `json:"tool_calls"`
				}
				Reason string `json:"finish_reason"`
			}
			Usage struct {
				Total int `json:"total_tokens"`
			}
			Model string
		}
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if response.Model != Model || len(response.Choices) != 1 || response.Choices[0].Reason != "tool_calls" || response.Choices[0].Message.Role != "assistant" || response.Usage.Total != 9 || len(response.Choices[0].Message.ToolCalls) != 1 || response.Choices[0].Message.ToolCalls[0] != good.Message.ToolCalls[0] {
			t.Fatal("native tool call, usage or finish reason changed")
		}
		time.Sleep(helperFreshness + time.Second)
		if b.Available("workspace") {
			t.Fatal("stale helper advertised")
		}
	})
}

func TestCompletionStreamAndStructuredOutput(t *testing.T) {
	for _, tc := range []struct {
		name, request, result string
		fragment              string
	}{
		{"text", `{"model":"chatgpt-subscription","messages":[{"role":"user","content":"JSON"}],"response_format":{"type":"json_object"},"stream":true,"stream_options":{"include_usage":true}}`, `{"message":{"content":"{\"nodes\":[]}"},"usage":{"prompt_tokens":3,"completion_tokens":2}}`, `"content":"{\"nodes\":[]}"`},
		{"tool", strings.Replace(completionRequest, `"tools":`, `"stream":true,"stream_options":{"include_usage":true},"tools":`, 1), toolResult, `"name":"read_table"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b := New()
				token, closeRun, _ := b.Open(t.Context(), "workspace", "g")
				defer closeRun()
				done := make(chan *httptest.ResponseRecorder, 1)
				go func() { done <- perform(t.Context(), b, token, tc.request) }()
				synctest.Wait()
				job, ok := b.Claim(confirmed, "helper")
				if !ok {
					t.Fatal("missing job")
				}
				if err := b.Finish(confirmed, "helper", job.ID, result(t, tc.result)); err != nil {
					t.Fatal(err)
				}
				w := <-done
				s := w.Body.String()
				if w.Code != 200 || w.Header().Get("Content-Type") != "text/event-stream" || strings.Count(s, "data: ") != 4 || !strings.Contains(s, `"object":"chat.completion.chunk"`) || !strings.Contains(s, tc.fragment) || !strings.Contains(s, `"total_tokens":`) || !strings.HasSuffix(s, "data: [DONE]\n\n") {
					t.Fatalf("unexpected stream: %s", s)
				}
			})
		})
	}
}

func TestCancellationAndCapabilityExpiry(t *testing.T) {
	for _, stop := range []string{"engine disconnected", "generation closed", "timeout"} {
		t.Run(stop, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b := New()
				token, closeRun, _ := b.Open(t.Context(), "workspace", "g")
				defer closeRun()
				for _, wrong := range []string{"site-token", "hxh_helper", "hxd_invalid", ""} {
					if w := perform(t.Context(), b, wrong, completionRequest); w.Code != 401 || strings.Contains(w.Body.String(), "sample") {
						t.Fatal("unscoped credential")
					}
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				done := make(chan *httptest.ResponseRecorder, 1)
				go func() { done <- perform(ctx, b, token, completionRequest) }()
				synctest.Wait()
				job, ok := b.Claim(confirmed, "h")
				if !ok {
					t.Fatal("missing job")
				}
				switch stop {
				case "engine disconnected":
					cancel()
				case "generation closed":
					closeRun()
				case "timeout":
					time.Sleep(callTimeout + time.Second)
				}
				w := <-done
				if w.Code < 400 || strings.Contains(w.Body.String(), "sample") {
					t.Fatal("missing safe failure")
				}
				if b.Active(confirmed, "h", job.ID) || b.Finish(confirmed, "h", job.ID, result(t, toolResult)) != ErrGone {
					t.Fatal("late or cancelled result accepted")
				}
				closeRun()
				if w := perform(t.Context(), b, token, completionRequest); w.Code != 401 {
					t.Fatal("expired capability accepted")
				}
			})
		})
	}
}

func TestResultConstraints(t *testing.T) {
	for _, tc := range []struct{ body, req string }{
		{`{"error":"/private/content"}`, completionRequest}, {`{"error":"failed","message":{"content":"extra"}}`, completionRequest},
		{`{"message":{"content":"   "}}`, completionRequest}, {`{"message":{"content":"plain"}}`, strings.Replace(completionRequest, `"tools":`, `"response_format":{"type":"json_schema"},"tools":`, 1)},
		{`{"message":{"content":"plain"}}`, strings.Replace(completionRequest, `"tools":`, `"tool_choice":"required","tools":`, 1)},
		{toolResult, strings.Replace(completionRequest, `"tools":`, `"tool_choice":"none","tools":`, 1)},
		{strings.Replace(toolResult, `{\"table\":\"demo\"}`, `null`, 1), completionRequest},
	} {
		var req request
		if err := json.Unmarshal([]byte(tc.req), &req); err != nil {
			t.Fatal(err)
		}
		if result(t, tc.body).validate(req) == nil {
			t.Errorf("invalid result accepted: %s", tc.body)
		}
	}
}

package subscriptiondraft

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type function struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type toolCall struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Function function `json:"function"`
}

type message struct {
	Content   *string    `json:"content"`
	ToolCalls []toolCall `json:"tool_calls,omitempty"`
}

type usage struct {
	Prompt     int `json:"prompt_tokens"`
	Completion int `json:"completion_tokens"`
}

type Result struct {
	Message *message `json:"message,omitempty"`
	Usage   *usage   `json:"usage,omitempty"`
	Error   string   `json:"error,omitempty"`
}

type request struct {
	Model         string     `json:"model"`
	Messages      []struct{} `json:"messages"`
	Stream        bool       `json:"stream"`
	StreamOptions struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options"`
	Tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	} `json:"tools"`
	ParallelToolCalls *bool           `json:"parallel_tool_calls"`
	ToolChoice        json.RawMessage `json:"tool_choice"`
	ResponseFormat    struct {
		Type string `json:"type"`
	} `json:"response_format"`
}

var errInvalid = errors.New("invalid draft response")
var errModel = errors.New("model is not bound to this capability")

// Only native calls from the current request can be handed back to the
// generation engine. Tool arguments stay as JSON strings for its dispatcher.
func (r Result) validate(req request) error {
	if r.Error != "" {
		if r.Message != nil || r.Usage != nil {
			return errInvalid
		}
		switch r.Error {
		case "failed", "unavailable", "cancelled":
			return nil
		default:
			return errInvalid
		}
	}
	if r.Message == nil || (r.Usage != nil && (r.Usage.Prompt < 0 || r.Usage.Completion < 0)) {
		return errInvalid
	}
	offered := make(map[string]bool, len(req.Tools))
	for _, t := range req.Tools {
		if t.Type == "function" {
			offered[t.Function.Name] = true
		}
	}
	choice := "auto"
	if len(req.ToolChoice) > 0 && string(req.ToolChoice) != "null" {
		if err := json.Unmarshal(req.ToolChoice, &choice); err != nil {
			var named struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			}
			if json.Unmarshal(req.ToolChoice, &named) != nil || !offered[named.Function.Name] {
				return errInvalid
			}
			offered = map[string]bool{named.Function.Name: true}
			choice = "required"
		}
	}
	calls := r.Message.ToolCalls
	if len(calls) == 0 {
		if choice == "required" || r.Message.Content == nil || strings.TrimSpace(*r.Message.Content) == "" {
			return errInvalid
		}
		// The native engine validates the final schema. Reject a non-JSON model
		// response here when it requested a JSON result.
		text := strings.TrimSpace(*r.Message.Content)
		if req.ResponseFormat.Type == "json_schema" || req.ResponseFormat.Type == "json_object" {
			if !json.Valid([]byte(text)) || (req.ResponseFormat.Type == "json_object" && text[0] != '{') {
				return errInvalid
			}
		}
	}
	if choice == "none" && len(calls) > 0 || req.ParallelToolCalls != nil && !*req.ParallelToolCalls && len(calls) > 1 {
		return errInvalid
	}
	seen := make(map[string]bool, len(calls))
	for _, c := range calls {
		args := strings.TrimSpace(c.Function.Arguments)
		if c.Type != "function" || !offered[c.Function.Name] || c.ID == "" || seen[c.ID] || !strings.HasPrefix(args, "{") || !json.Valid([]byte(args)) {
			return errInvalid
		}
		seen[c.ID] = true
	}
	return nil
}

// ServeHTTP implements the engine's chat-completions endpoint. No other
// credential (including the install's site token) can open or use this route.
func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path != Path+"/chat/completions" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		draftError(w, http.StatusMethodNotAllowed, "invalid_method")
		return
	}
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || !b.authorized(token) {
		draftError(w, http.StatusUnauthorized, "invalid_generation_token")
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<20))
	var req request
	if err != nil || json.Unmarshal(raw, &req) != nil || len(req.Messages) == 0 {
		draftError(w, http.StatusBadRequest, "invalid_draft_request")
		return
	}
	result, err := b.complete(r.Context(), token, raw, req)
	if errors.Is(err, errModel) {
		draftError(w, http.StatusBadRequest, "invalid_draft_request")
		return
	}
	if err != nil {
		status := http.StatusServiceUnavailable
		if errors.Is(err, context.DeadlineExceeded) {
			status = http.StatusGatewayTimeout
		}
		draftError(w, status, "draft_helper_unavailable")
		return
	}
	if result.Error != "" {
		draftError(w, http.StatusBadGateway, "draft_helper_"+result.Error)
		return
	}
	respond(w, req, result)
}

func draftError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": code, "message": code, "type": "subscription_draft_error"}})
}

func respond(w http.ResponseWriter, req request, result Result) {
	body := map[string]any{"id": "chatcmpl-" + newID(), "created": time.Now().Unix(), "model": req.Model}
	message := map[string]any{"role": "assistant", "content": result.Message.Content}
	reason := "stop"
	if len(result.Message.ToolCalls) > 0 {
		reason = "tool_calls"
		message["tool_calls"] = result.Message.ToolCalls
	}
	var counts map[string]int
	if u := result.Usage; u != nil {
		counts = map[string]int{"prompt_tokens": u.Prompt, "completion_tokens": u.Completion, "total_tokens": u.Prompt + u.Completion}
	}
	if !req.Stream {
		w.Header().Set("Content-Type", "application/json")
		body["object"] = "chat.completion"
		body["choices"] = []any{map[string]any{"index": 0, "message": message, "finish_reason": reason}}
		if counts != nil {
			body["usage"] = counts
		}
		_ = json.NewEncoder(w).Encode(body)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	body["object"] = "chat.completion.chunk"
	chunk := func(choices []any) {
		body["choices"] = choices
		data, _ := json.Marshal(body)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", data)
	}
	if len(result.Message.ToolCalls) > 0 {
		calls := make([]map[string]any, 0, len(result.Message.ToolCalls))
		for index, c := range result.Message.ToolCalls {
			calls = append(calls, map[string]any{"index": index, "id": c.ID, "type": c.Type, "function": c.Function})
		}
		message["tool_calls"] = calls
	}
	chunk([]any{map[string]any{"index": 0, "delta": message, "finish_reason": nil}})
	chunk([]any{map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": reason}})
	if req.StreamOptions.IncludeUsage && counts != nil {
		body["usage"] = counts
		chunk([]any{})
	}
	_, _ = io.WriteString(w, "data: [DONE]\n\n")
}

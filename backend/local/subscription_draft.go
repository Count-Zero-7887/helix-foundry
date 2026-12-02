package local

import (
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/helixdb/helix-foundry/backend/agent"
	"github.com/helixdb/helix-foundry/backend/store/model"
	"github.com/helixdb/helix-foundry/backend/subscriptiondraft"
)

func subscriptionHost(host agent.Host) bool {
	if !slices.Contains(host.Runtimes, model.FoundryAgentRuntimeCodex) {
		return false
	}
	return slices.ContainsFunc(host.Accounts, func(a agent.HostAccount) bool {
		return a.Runtime == model.FoundryAgentRuntimeCodex && a.State == agent.AccountSignedIn && strings.TrimSpace(a.Subscription) != "" && agent.VersionAtLeast(a.Version, agent.MinCodexVersion)
	})
}

func (h *agentHostHandler) registerDraft(b *subscriptiondraft.Broker) {
	authorized := func(next func(http.ResponseWriter, *http.Request, []string, string)) http.HandlerFunc {
		return h.withHost(func(w http.ResponseWriter, r *http.Request, host agent.Host) {
			if !subscriptionHost(host) {
				h.refuse(w, hostError{http.StatusForbidden, "draft_unavailable", "this helper needs a signed-in ChatGPT subscription"})
				return
			}
			workspaces, err := h.dir.CodexDraftWorkspaces(r.Context())
			if err != nil {
				h.failed(w, r, err)
				return
			}
			if len(workspaces) == 0 {
				h.refuse(w, hostError{http.StatusForbidden, "draft_unavailable", "no workspace has confirmed use of this helper"})
				return
			}
			next(w, r, workspaces, host.ID)
		})
	}
	h.mux.HandleFunc("POST /agent-host/draft/claim", authorized(func(w http.ResponseWriter, r *http.Request, ws []string, host string) {
		var offer struct {
			AskModel string `json:"ask_model"`
		}
		if r.ContentLength != 0 && decode(r, &offer) != nil {
			h.refuse(w, invalid("invalid helper claim"))
			return
		}
		job, ok := b.ClaimWithAsk(ws, host, offer.AskModel)
		if !ok {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		writeHost(w, http.StatusOK, job)
	}))
	h.mux.HandleFunc("POST /agent-host/draft/jobs/{job}/active", authorized(func(w http.ResponseWriter, r *http.Request, ws []string, host string) {
		if !b.Active(ws, host, r.PathValue("job")) {
			h.refuse(w, errTurnLost)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	h.mux.HandleFunc("POST /agent-host/draft/jobs/{job}/finish", authorized(func(w http.ResponseWriter, r *http.Request, ws []string, host string) {
		var result subscriptiondraft.Result
		if decode(r, &result) != nil {
			h.refuse(w, invalid("invalid draft result"))
			return
		}
		err := b.Finish(ws, host, r.PathValue("job"), result)
		if errors.Is(err, subscriptiondraft.ErrGone) {
			h.refuse(w, errTurnLost)
			return
		}
		if err != nil {
			h.refuse(w, invalid("invalid draft result"))
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
}

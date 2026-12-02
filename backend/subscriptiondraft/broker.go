// Package subscriptiondraft connects local ontology drafts and opted-in Ask
// questions to the owner's paired Codex helper. Inference stays in memory.
package subscriptiondraft

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"sync"
	"time"
)

const (
	Model           = "chatgpt-subscription"
	Path            = "/subscription-draft/v1"
	maxJobs         = 16
	callTimeout     = 5 * time.Minute
	helperFreshness = 30 * time.Second
)

var ErrGone = errors.New("draft call is no longer active")
var errBusy = errors.New("draft helper is busy")

type generation struct {
	workspace, id string
	askModel      string // empty for drafts; questions only go to helpers offering this model
	ctx           context.Context
}

type Job struct {
	ID         string          `json:"job_id"`
	Workspace  string          `json:"workspace_id"`
	Generation string          `json:"generation_id"`
	Ask        bool            `json:"ask,omitempty"`
	Request    json.RawMessage `json:"request"`
}

type pending struct {
	Job
	generation *generation
	host       string
	options    request
	ctx        context.Context
	result     chan Result
}

type Broker struct {
	mu       sync.Mutex
	runs     map[string]*generation
	jobs     map[string]*pending
	order    []string
	lastSeen map[string]time.Time // last eligible generation-capable poll for this workspace
	askHosts map[string]askHost   // authenticated helper ID to its current offer
}

type askHost struct {
	model      string
	workspaces []string
	seen       time.Time
}

var modelID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`)

// ValidAskModel requires a model the helper can verify from thread/start.
// The subscription alias selects a default only for ontology generation.
func ValidAskModel(name string) bool {
	return name != Model && modelID.MatchString(name)
}

func New() *Broker {
	return &Broker{runs: make(map[string]*generation), jobs: make(map[string]*pending), lastSeen: make(map[string]time.Time), askHosts: make(map[string]askHost)}
}

func newID() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// Open issues a capability to the engine, never to the browser or helper.
// Its lifetime is bounded even when a generator fails to close it.
func (b *Broker) Open(ctx context.Context, workspace, id string) (string, func(), error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.open(ctx, workspace, id, "")
}

// OpenAsk pins this attempt to the model offered by a recent authorized
// helper. A legacy helper cannot claim it, even if it shares the workspace.
func (b *Broker) OpenAsk(ctx context.Context, workspace, id string) (model, token string, release func(), err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	model = b.askModel(workspace)
	if model == "" {
		return "", "", nil, errors.New("no single Ask model is available from the paired helpers")
	}
	token, release, err = b.open(ctx, workspace, id, model)
	return
}

// open and askModel run under b.mu.
func (b *Broker) open(ctx context.Context, workspace, id, askModel string) (string, func(), error) {
	if workspace == "" || id == "" || ctx.Err() != nil {
		return "", nil, ErrGone
	}
	for _, g := range b.runs {
		if g.workspace == workspace && g.id == id && g.ctx.Err() == nil {
			return "", nil, errors.New("draft already active")
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, 2*time.Hour)
	token := "hxd_" + newID()
	b.runs[token] = &generation{workspace: workspace, id: id, askModel: askModel, ctx: runCtx}
	context.AfterFunc(runCtx, func() { b.mu.Lock(); delete(b.runs, token); b.mu.Unlock() })
	return token, cancel, nil
}

func (b *Broker) authorized(token string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	run := b.runs[token]
	return run != nil && run.ctx.Err() == nil
}

// Available requires a recent poll of the draft protocol by an authorized host.
// An older, chat-only helper never advertises itself here.
func (b *Broker) Available(workspace string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return time.Since(b.lastSeen[workspace]) < helperFreshness
}

func (b *Broker) AskAvailable(workspace string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.askModel(workspace) != ""
}

func (b *Broker) askModel(workspace string) string {
	var selected string
	for id, h := range b.askHosts {
		if time.Since(h.seen) >= helperFreshness {
			delete(b.askHosts, id)
			continue
		}
		if slices.Contains(h.workspaces, workspace) {
			if selected != "" && selected != h.model {
				return "" // different active pins need an explicit choice on the helpers
			}
			selected = h.model
		}
	}
	return selected
}

func (j *pending) active() bool {
	return j != nil && j.ctx.Err() == nil && j.generation.ctx.Err() == nil
}

// Claim assigns each call once. If its helper stops, the engine receives a
// bounded timeout. A second helper never repeats an already submitted call.
func (b *Broker) Claim(workspaces []string, host string) (Job, bool) {
	return b.ClaimWithAsk(workspaces, host, "")
}

func (b *Broker) ClaimWithAsk(workspaces []string, host, askModel string) (Job, bool) {
	if host == "" {
		return Job{}, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	if ValidAskModel(askModel) {
		b.askHosts[host] = askHost{model: askModel, workspaces: slices.Clone(workspaces), seen: now}
	} else {
		delete(b.askHosts, host)
		askModel = ""
	}
	for _, ws := range workspaces {
		b.lastSeen[ws] = now
	}
	for _, id := range b.order {
		j := b.jobs[id]
		if j.active() && j.host == "" && slices.Contains(workspaces, j.Workspace) && (j.generation.askModel == "" || j.generation.askModel == askModel) {
			j.host = host
			return j.Job, true
		}
	}
	return Job{}, false
}

func (b *Broker) Active(workspaces []string, host, id string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	j := b.jobs[id]
	if host == "" || !j.active() || j.host != host || !slices.Contains(workspaces, j.Workspace) {
		return false
	}
	// A helper heartbeats rather than polling while it is running a call.
	if h, ok := b.askHosts[host]; ok {
		h.workspaces, h.seen = slices.Clone(workspaces), time.Now()
		b.askHosts[host] = h
	}
	return true
}

func (b *Broker) Finish(workspaces []string, host, id string, result Result) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	j := b.jobs[id]
	if host == "" || !j.active() || j.host != host || !slices.Contains(workspaces, j.Workspace) {
		return ErrGone
	}
	if err := result.validate(j.options); err != nil {
		return err
	}
	delete(b.jobs, id)
	j.result <- result
	return nil
}

func (b *Broker) complete(ctx context.Context, token string, req json.RawMessage, options request) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	b.mu.Lock()
	g := b.runs[token]
	if g == nil || g.ctx.Err() != nil {
		b.mu.Unlock()
		return Result{}, ErrGone
	}
	model := g.askModel
	if model == "" {
		model = Model
	}
	if options.Model != model {
		b.mu.Unlock()
		return Result{}, errModel
	}
	if len(b.jobs) >= maxJobs {
		b.mu.Unlock()
		return Result{}, errBusy
	}
	id := newID()
	j := &pending{Job: Job{ID: id, Workspace: g.workspace, Generation: g.id, Ask: g.askModel != "", Request: req}, generation: g, ctx: ctx, options: options, result: make(chan Result, 1)}
	b.jobs[id] = j
	b.order = append(b.order, id)
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.jobs, id)
		if i := slices.Index(b.order, id); i >= 0 {
			b.order = slices.Delete(b.order, i, i+1)
		}
	}()
	select {
	case r := <-j.result:
		return r, nil
	case <-ctx.Done():
		return Result{}, ctx.Err()
	case <-g.ctx.Done():
		return Result{}, ErrGone
	}
}

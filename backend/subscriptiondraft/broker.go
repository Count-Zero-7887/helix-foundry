// Package subscriptiondraft connects a local ontology generation to its owner's
// paired Codex helper. Prompts and responses live only in memory.
package subscriptiondraft

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	ctx           context.Context
}

type Job struct {
	ID         string          `json:"job_id"`
	Workspace  string          `json:"workspace_id"`
	Generation string          `json:"generation_id"`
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
}

func New() *Broker {
	return &Broker{runs: make(map[string]*generation), jobs: make(map[string]*pending), lastSeen: make(map[string]time.Time)}
}

func newID() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// Open issues a capability to the engine, never to the browser or helper.
// Its lifetime is bounded even when a generator fails to close it.
func (b *Broker) Open(ctx context.Context, workspace, id string) (string, func(), error) {
	if workspace == "" || id == "" || ctx.Err() != nil {
		return "", nil, ErrGone
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, g := range b.runs {
		if g.workspace == workspace && g.id == id && g.ctx.Err() == nil {
			return "", nil, errors.New("draft already active")
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, 2*time.Hour)
	token := "hxd_" + newID()
	b.runs[token] = &generation{workspace: workspace, id: id, ctx: runCtx}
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

func (j *pending) active() bool {
	return j != nil && j.ctx.Err() == nil && j.generation.ctx.Err() == nil
}

// Claim assigns each call once. If its helper stops, the engine receives a
// bounded timeout. A second helper never repeats an already submitted call.
func (b *Broker) Claim(workspaces []string, host string) (Job, bool) {
	if host == "" {
		return Job{}, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	for _, ws := range workspaces {
		b.lastSeen[ws] = now
	}
	for _, id := range b.order {
		j := b.jobs[id]
		if j.active() && j.host == "" && slices.Contains(workspaces, j.Workspace) {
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
	return host != "" && j.active() && j.host == host && slices.Contains(workspaces, j.Workspace)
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
	if len(b.jobs) >= maxJobs {
		b.mu.Unlock()
		return Result{}, errBusy
	}
	id := newID()
	j := &pending{Job: Job{ID: id, Workspace: g.workspace, Generation: g.id, Request: req}, generation: g, ctx: ctx, options: options, result: make(chan Result, 1)}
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

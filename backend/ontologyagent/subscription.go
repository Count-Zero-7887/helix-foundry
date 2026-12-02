package ontologyagent

import (
	"context"
	"slices"

	"github.com/helixdb/helix-foundry/backend/ontologygen"
	agentv1 "github.com/helixdb/helix-foundry/backend/pb/gen/go/ontology_agent/v1"
	"github.com/helixdb/helix-foundry/backend/store/model"
)

// SubscriptionDrafts gives a local agent a per-attempt capability for the
// owner's helper. Only the install constructs the loopback URL and model.
type SubscriptionDrafts struct {
	Open func(ctx context.Context, workspaceID, generationID string) (string, func(), error)
	// OpenAsk returns the helper's model ID and an attempt-scoped capability.
	OpenAsk func(ctx context.Context, workspaceID, questionID string) (model, capability string, release func(), err error)
	BaseURL string
	Model   string
}

func (g *Generator) resolveDraft(ctx context.Context, gen *model.OntologyGeneration, info *agentv1.GetInfoResponse) (Draft, func(), error) {
	switch gen.Input.DraftRuntime {
	case "":
		d, err := g.AI.Draft(ctx, gen.WorkspaceID, info.GetProviders())
		return d, nil, err
	case "codex":
	default:
		return Draft{}, nil, &ontologygen.Failure{Message: "unknown generation runtime", Permanent: true}
	}
	b := g.Subscription
	if b == nil || !info.GetPrivateModelHosts() || !slices.Contains(info.GetProviders(), string(KindOpenAICompatible)) {
		return Draft{}, nil, &ontologygen.Failure{Message: "this installation cannot generate with a paired ChatGPT helper", Permanent: true}
	}
	key, release, err := b.Open(ctx, gen.WorkspaceID, gen.ID)
	if err != nil {
		return Draft{}, nil, &ontologygen.Failure{Message: "could not open the ChatGPT helper session for this generation", Err: err}
	}
	// Subscription usage counts toward the account's limits and carries no
	// separate API token charge in Foundry's spend records.
	spec := ModelSpec{Name: b.Model, Price: PriceFree{}}
	return Draft{
		Models: TurnModels{
			Endpoint: Endpoint{Provider: OpenAICompatible{BaseURL: b.BaseURL, API: CompatChatCompletions}, CallTimeoutSecs: 300, MaxCallsInFlight: 1},
			Draft:    spec, Extract: spec, Verify: spec,
		},
		Key: NewModelKey(key),
		Failure: func(_ context.Context, f ModelFailure) error {
			// The engine has already retried the call. Leave another paid or
			// quota-limited attempt to the owner and keep provider text private.
			return &ontologygen.Failure{Message: "ChatGPT generation ended with model error " + string(f) + "; check the paired helper and generate again", Permanent: true}
		},
	}, release, nil
}

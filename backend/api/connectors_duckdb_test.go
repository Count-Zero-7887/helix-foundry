package api

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/helixdb/helix-foundry/backend/config"
	"github.com/helixdb/helix-foundry/backend/connector"
	foundryv1 "github.com/helixdb/helix-foundry/backend/pb/gen/go/helix/foundry/v1"
	"github.com/helixdb/helix-foundry/backend/plan"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestDuckDBConnectorLifecycle(t *testing.T) {
	ctx := context.Background()
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/discover" || r.Header.Get("Authorization") != "Bearer operator-only" {
			t.Error("wrong discovery route or missing deployment credential")
		}
		io.WriteString(w, `{"tables":[{"name":"postings","columns":[{"name":"id","type":"BIGINT"}],"primary_key":["id"]}]}`)
	}))
	defer bridge.Close()
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_URL", bridge.URL)
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN", "operator-only")
	s, store, keys := connectorService(t, "http://unused", nil)
	var err error
	s.deps.ConnectorCatalog, err = s.deps.ConnectorCatalog.WithLocalDuckDB(true)
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Catalog, err = plan.NewCatalog([]config.PlanConfig{{Code: "local", DisplayName: "Local", Kinds: []string{"duckdb"}}}, connector.KindNames())
	if err != nil {
		t.Fatal(err)
	}
	kinds, err := s.ListConnectorKinds(ctx, &foundryv1.ListConnectorKindsRequest{WorkspaceId: "w"})
	if err != nil || !slices.ContainsFunc(kinds.GetKinds(), func(k *foundryv1.ConnectorKind) bool { return k.GetKind() == "duckdb" && k.GetAvailable() }) {
		t.Fatalf("catalog did not offer DuckDB: %v", err)
	}
	d := &foundryv1.DuckDBConnectorConfig{Source: "sibyl"}
	cfg := &foundryv1.ConnectorConfig{Kind: &foundryv1.ConnectorConfig_Duckdb{Duckdb: d}}
	tested, err := s.TestConnector(ctx, &foundryv1.TestConnectorRequest{WorkspaceId: "w", Config: cfg})
	if err != nil || len(tested.GetDiscovery().GetTables()) != 1 {
		t.Fatalf("discovery = %+v, %v", tested, err)
	}
	create := &foundryv1.CreateConnectorRequest{WorkspaceId: "w", Name: "Sibyl", Config: cfg}
	if _, err = s.CreateConnector(ctx, create); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("unbounded create: %v", err)
	}
	d.Tables = []string{"postings"}
	created, err := s.CreateConnector(ctx, create)
	if err != nil {
		t.Fatal(err)
	}
	c := created.GetConnector()
	if c.GetKind() != "duckdb" || c.GetConfig().GetDuckdb().GetSource() != "sibyl" || !slices.Equal(c.GetConfig().GetDuckdb().GetTables(), d.Tables) {
		t.Fatalf("wrong stored config %+v", c)
	}
	row := store.rows[c.GetId()]
	secret, err := keys.Open(row.SecretCiphertext, row.SecretKeyID, connector.SecretContext(c.GetId()))
	if err != nil || len(secret) != 0 || row.SecretHint != "" || row.NextSyncAt == nil {
		t.Fatal("connector persisted a credential or did not schedule an initial sync")
	}
	d.Tables = nil
	if _, err = s.UpdateConnector(ctx, &foundryv1.UpdateConnectorRequest{WorkspaceId: "w", Id: c.GetId(), Config: cfg}); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("unbounded edit: %v", err)
	}
}

package connector

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func wiredDuckDB(t *testing.T, handler http.HandlerFunc) Kind {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_URL", server.URL)
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN", "operator-token")
	c, err := NewCatalogOf().WithLocalDuckDB(true)
	if err != nil {
		t.Fatal(err)
	}
	return kindOf(t, c, "duckdb")
}

func TestDuckDBBridgeAvailability(t *testing.T) {
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN", "")
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_URL", "")
	c := NewCatalogOf()
	if got, err := c.WithLocalDuckDB(true); err != nil || got != c {
		t.Fatalf("unconfigured catalog = %v, %v", got, err)
	}
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_URL", "http://host.docker.internal:8123")
	if _, err := c.WithLocalDuckDB(true); err == nil {
		t.Fatal("missing bearer token accepted")
	}
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN", "operator-token")
	if got, err := c.WithLocalDuckDB(false); err != nil || got != c {
		t.Fatalf("hosted catalog = %v, %v", got, err)
	}
	configured, err := c.WithLocalDuckDB(true)
	if err != nil || len(configured.Kinds()) != 1 || !slices.Contains(KindNames(), "duckdb") {
		t.Fatalf("configured catalog = %v, %v", configured, err)
	}
	t.Setenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_URL", "http://example.com")
	if _, err := c.WithLocalDuckDB(true); err == nil {
		t.Fatal("cleartext external bridge accepted")
	}
}

func TestDuckDBReadsNamedTables(t *testing.T) {
	const catalog = `{"tables":[{"name":"postings","columns":[{"name":"id","type":"BIGINT"},{"name":"amount","type":"DECIMAL(18,2)","nullable":true}],"primary_key":["id"]}]}`
	var requested []string
	kind := wiredDuckDB(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer operator-token" {
			t.Errorf("wrong method or authentication")
		}
		requested = append(requested, r.URL.Path)
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/v1/discover":
			if string(body) != `{"source":"sibyl","tables":["postings"]}` {
				t.Errorf("discovery body %s", body)
			}
			io.WriteString(w, catalog)
		case "/v1/rows":
			if string(body) != `{"source":"sibyl","table":"postings","columns":[{"name":"id","type":"BIGINT"},{"name":"amount","type":"DECIMAL(18,2)","nullable":true}],"primary_key":["id"]}` {
				t.Errorf("rows body %s", body)
			}
			io.WriteString(w, "{\"row\":{\"id\":9007199254740993,\"amount\":\"10.05\"}}\n{\"done\":true,\"count\":1}\n")
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	})
	ctx := context.Background()
	src := Source{Settings: json.RawMessage(`{"source":"sibyl","tables":["postings"]}`), ForSync: true}
	if _, err := kind.Prepare(src); err != nil {
		t.Fatal(err)
	}
	d, err := kind.Discover(ctx, src)
	if err != nil || len(d.Tables) != 1 || !slices.Equal(d.Tables[0].PrimaryKey, []string{"id"}) {
		t.Fatalf("discovery = %+v, %v", d, err)
	}
	var sink rawDuckRows
	if _, err := kind.Sync(ctx, src, d.Tables[0], &sink); err != nil || len(sink.raw) != 1 ||
		sink.raw[0] != `{"id":9007199254740993,"amount":"10.05"}` {
		t.Fatalf("rows = %q, %v", sink.raw, err)
	}
	if _, err := kind.Sync(ctx, src, Table{Name: "other"}, &sink); err == nil || len(requested) != 2 {
		t.Fatalf("read outside selection: err %v, paths %v", err, requested)
	}
	src.Settings = json.RawMessage(`{"source":"sibyl","tables":[]}`)
	if _, err := kind.Discover(ctx, src); err == nil || len(requested) != 2 {
		t.Fatal("sync discovered an empty selection")
	}
}

type rawDuckRows struct {
	rowSink
	raw []string
}

func (s *rawDuckRows) WriteJSON(b []byte) error {
	s.raw = append(s.raw, string(b))
	return nil
}

func TestDuckDBRejectsIncompleteReads(t *testing.T) {
	table := Table{Name: "postings", Columns: []Column{{Name: "id"}}}
	const row = "{\"row\":{\"id\":1}}\n"
	for _, bad := range []string{"", row, row + `{"done":true,"count":0}`, row + `{"done":true}`,
		"{\"done\":true,\"count\":0}\n" + row, `{"row":{}}`, `{"error":"private data"}`, `{"row":{"bad":1}}`,
		`{"row":null,"done":true,"count":0}`} {
		if err := readDuckDBRows(strings.NewReader(bad), table, &rawDuckRows{}); err == nil || strings.Contains(err.Error(), "private data") {
			t.Errorf("incomplete stream accepted or leaked: %q: %v", bad, err)
		}
	}
	if err := readDuckDBRows(strings.NewReader(`{"done":true,"count":0}`), table, &rawDuckRows{}); err != nil {
		t.Fatal(err)
	}
}

func TestDuckDBSchemaDriftOnEmptyTable(t *testing.T) {
	kind := wiredDuckDB(t, func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Columns    []Column `json:"columns"`
			PrimaryKey []string `json:"primary_key"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Columns) != 1 ||
			!slices.Equal(req.PrimaryKey, []string{"id"}) {
			t.Error("rows request did not carry the discovered schema")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if req.Columns[0].Type != "VARCHAR" {
			w.WriteHeader(http.StatusConflict)
			io.WriteString(w, "sensitive source detail")
			return
		}
		io.WriteString(w, `{"done":true,"count":0}`)
	})
	src := Source{Settings: json.RawMessage(`{"source":"sibyl","tables":["postings"]}`), ForSync: true}
	table := Table{Name: "postings", Columns: []Column{{Name: "id", Type: "BIGINT"}}, PrimaryKey: []string{"id"}}
	var sink rawDuckRows
	_, err := kind.Sync(context.Background(), src, table, &sink)
	if err == nil || !strings.Contains(err.Error(), "schema changed") || strings.Contains(err.Error(), "sensitive") ||
		len(sink.raw) != 0 {
		t.Fatalf("stale schema on empty table: rows = %d, err = %v", len(sink.raw), err)
	}
	table.Columns[0].Type = "VARCHAR"
	if _, err = kind.Sync(context.Background(), src, table, &sink); err != nil || len(sink.raw) != 0 {
		t.Fatalf("fresh schema on empty table: rows = %d, err = %v", len(sink.raw), err)
	}
}

func TestDuckDBRejectsUnexpectedCatalogAndSourceErrors(t *testing.T) {
	reply := `{"tables":[{"name":"wrong","columns":[{"name":"id","type":"INTEGER"}]}]}`
	code := http.StatusOK
	kind := wiredDuckDB(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code); io.WriteString(w, reply) })
	src := Source{Settings: json.RawMessage(`{"source":"sibyl","tables":["postings"]}`)}
	if _, err := kind.Discover(context.Background(), src); err == nil {
		t.Fatal("returned unexpected table")
	}
	code, reply = http.StatusServiceUnavailable, "sensitive database data"
	if _, err := kind.Discover(context.Background(), src); err == nil || strings.Contains(err.Error(), reply) {
		t.Fatal("leaked bridge error or failed to reject it")
	}
}

func TestDuckDBRedirectNeverForwardsCredentials(t *testing.T) {
	to := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("followed a redirect") }))
	defer to.Close()
	kind := wiredDuckDB(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, to.URL, http.StatusTemporaryRedirect)
	})
	if _, err := kind.Discover(context.Background(), Source{Settings: json.RawMessage(`{"source":"sibyl"}`)}); err == nil {
		t.Fatal("redirect treated as successful discovery")
	}
}

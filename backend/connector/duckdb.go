package connector

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

// DuckDBSettings contains operator-published aliases, never paths, queries or
// connection credentials. An empty selection is for the discovery form only.
type DuckDBSettings struct {
	Source string   `json:"source"`
	Tables []string `json:"tables"`
}

var duckAlias = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,127}$`)

type duckDBKind struct {
	url, token string
	client     *http.Client
}

func (*duckDBKind) Name() string        { return "duckdb" }
func (*duckDBKind) DisplayName() string { return "DuckDB" }
func (*duckDBKind) Hint(string) string  { return "" }

// WithLocalDuckDB enables the operator's read-only DuckDB bridge only on a
// standalone host. Connector authors cannot set the target or bearer token.
func (c *Catalog) WithLocalDuckDB(local bool) (*Catalog, error) {
	if !local {
		return c, nil
	}
	address := strings.TrimSpace(os.Getenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_URL"))
	token := strings.TrimSpace(os.Getenv("HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN"))
	if address == "" && token == "" {
		return c, nil
	}
	u, err := url.Parse(address)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery ||
		u.Fragment != "" || u.Path != "" && u.Path != "/" || token == "" || strings.ContainsAny(token, "\r\n\t ") {
		return nil, errors.New("configure a DuckDB bridge origin and bearer token on the local host")
	}
	host := strings.ToLower(u.Hostname())
	localOrigin := host == "localhost" || host == "host.docker.internal" || net.ParseIP(host).IsLoopback()
	if u.Scheme != "https" && !(localOrigin && u.Scheme == "http") {
		return nil, errors.New("configure HTTPS for a DuckDB bridge outside the local host")
	}
	// Never route the local bridge credential through an environment proxy
	// or forward it on redirects.
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	// Sibyl completes a bounded query on its app-owned snapshot before the
	// bridge sends its first response header.
	transport.ResponseHeaderTimeout = 150 * time.Second
	kind := &duckDBKind{url: strings.TrimRight(address, "/"), token: token,
		client: &http.Client{Transport: transport, CheckRedirect: noRedirects}}
	kinds := c.Kinds()
	pos := slices.IndexFunc(kinds, func(k Kind) bool { return k.Name() == "events" })
	if pos < 0 {
		pos = len(kinds)
	}
	return NewCatalogOf(slices.Insert(kinds, pos, Kind(kind))...), nil
}

func duckDBSettings(src Source) (DuckDBSettings, error) {
	var s DuckDBSettings
	if json.Unmarshal(src.Settings, &s) != nil || !duckAlias.MatchString(s.Source) || src.Secret != "" {
		return s, invalid("enter the published DuckDB source name")
	}
	if src.ForSync && len(s.Tables) == 0 {
		return s, invalid("select at least one DuckDB table to sync")
	}
	if len(s.Tables) > 256 {
		return s, invalid("select at most 256 DuckDB tables")
	}
	seen := make(map[string]bool, len(s.Tables))
	for _, table := range s.Tables {
		if !duckAlias.MatchString(table) || seen[table] {
			return s, invalid("select distinct published DuckDB table names")
		}
		seen[table] = true
	}
	slices.Sort(s.Tables)
	return s, nil
}

func (k *duckDBKind) Prepare(src Source) (json.RawMessage, error) {
	s, err := duckDBSettings(src)
	if err != nil {
		return nil, err
	}
	return json.Marshal(s)
}

// No bridge response text is included in connection or sync failures. It
// could contain a database path, financial row, or underlying SQL statement.
func (k *duckDBKind) post(ctx context.Context, path string, body any) (io.ReadCloser, error) {
	b, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, k.url+path, bytes.NewReader(b))
	if err != nil {
		return nil, refused(nil, "invalid DuckDB bridge configuration")
	}
	req.Header.Set("Authorization", "Bearer "+k.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := k.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, refused(nil, "DuckDB bridge unavailable; check the host bridge and retry")
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		switch res.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return nil, refused(nil, "DuckDB bridge refused access; check the bridge token and source permissions")
		case http.StatusBadRequest, http.StatusNotFound, http.StatusUnprocessableEntity:
			return nil, refused(nil, "DuckDB source or selected table is unavailable; check the host's published names")
		case http.StatusConflict:
			return nil, refused(nil, "DuckDB table schema changed during the sync; check the published table and sync again")
		default:
			return nil, refused(nil, "DuckDB bridge could not read the database (HTTP %d)", res.StatusCode)
		}
	}
	return res.Body, nil
}

func (k *duckDBKind) Discover(ctx context.Context, src Source) (Discovery, error) {
	ctx, cancel := context.WithTimeout(ctx, 150*time.Second)
	defer cancel()
	s, err := duckDBSettings(src)
	if err != nil {
		return Discovery{}, err
	}
	if s.Tables == nil {
		s.Tables = []string{}
	}
	body, err := k.post(ctx, "/v1/discover", s)
	if err != nil {
		return Discovery{}, err
	}
	defer body.Close()
	const maxCatalog = 4 << 20
	raw, err := io.ReadAll(io.LimitReader(body, maxCatalog+1))
	var catalog struct {
		Tables []struct {
			Name       string   `json:"name"`
			Columns    []Column `json:"columns"`
			PrimaryKey []string `json:"primary_key"`
		} `json:"tables"`
	}
	badCatalog := refused(nil, "DuckDB bridge returned an invalid catalog")
	if err != nil || len(raw) > maxCatalog || json.Unmarshal(raw, &catalog) != nil || catalog.Tables == nil || len(catalog.Tables) > 256 {
		return Discovery{}, badCatalog
	}
	set := newTableSet()
	for _, t := range catalog.Tables {
		if !duckAlias.MatchString(t.Name) || set.byName[t.Name] != nil || len(t.Columns) == 0 ||
			len(s.Tables) > 0 && !slices.Contains(s.Tables, t.Name) {
			return Discovery{}, badCatalog
		}
		columns := map[string]bool{}
		for _, c := range t.Columns {
			if c.Name == "" || c.Type == "" || columns[c.Name] {
				return Discovery{}, badCatalog
			}
			columns[c.Name] = true
		}
		for _, key := range t.PrimaryKey {
			if !columns[key] {
				return Discovery{}, badCatalog
			}
			delete(columns, key)
		}
		set.byName[t.Name] = &Table{Name: t.Name, Columns: t.Columns, PrimaryKey: t.PrimaryKey, Dense: true}
	}
	return set.discovery(s.Tables)
}

func (k *duckDBKind) Sync(ctx context.Context, src Source, table Table, w RowWriter) (Table, error) {
	s, err := duckDBSettings(src)
	if err != nil {
		return table, err
	}
	if !slices.Contains(s.Tables, table.Name) {
		return table, invalid("DuckDB table is outside this connection's selection")
	}
	// Bind this read to discovery, even if the result has no rows. The
	// bridge compares these fields on the snapshot that produces the rows.
	body, err := k.post(ctx, "/v1/rows", struct {
		Source     string   `json:"source"`
		Table      string   `json:"table"`
		Columns    []Column `json:"columns"`
		PrimaryKey []string `json:"primary_key"`
	}{s.Source, table.Name, table.Columns, table.PrimaryKey})
	if err != nil {
		return table, err
	}
	defer body.Close()
	return table, readDuckDBRows(body, table, w)
}

// Each stream finishes with an explicit row count. A broken connection at a
// row boundary must fail the sync rather than publish an incomplete snapshot.
func readDuckDBRows(r io.Reader, table Table, w RowWriter) error {
	lines := bufio.NewScanner(r)
	lines.Buffer(make([]byte, 64<<10), 16<<20)
	count := 0
	done := false
	invalidStream := refused(nil, "DuckDB bridge returned an invalid or incomplete row stream")
	for lines.Scan() {
		var msg struct {
			Row   json.RawMessage `json:"row"`
			Done  *bool           `json:"done"`
			Count *int            `json:"count"`
		}
		if done || json.Unmarshal(lines.Bytes(), &msg) != nil {
			return invalidStream
		}
		if msg.Done != nil || msg.Count != nil {
			if msg.Done == nil || !*msg.Done || msg.Count == nil || *msg.Count != count || msg.Row != nil {
				return invalidStream
			}
			done = true
			continue
		}
		// Reject schema drift between discovery and streaming. Keep raw JSON
		// for the writer so BIGINTs never pass through a floating-point value.
		var fields map[string]json.RawMessage
		if json.Unmarshal(msg.Row, &fields) != nil || fields == nil || len(fields) != len(table.Columns) {
			return invalidStream
		}
		for _, col := range table.Columns {
			if _, ok := fields[col.Name]; !ok {
				return invalidStream
			}
		}
		if err := w.WriteJSON(msg.Row); err != nil {
			return fmt.Errorf("write DuckDB table: %w", err)
		}
		count++
	}
	if lines.Err() != nil || !done {
		return invalidStream
	}
	return nil
}

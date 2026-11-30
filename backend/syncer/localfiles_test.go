package syncer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/helixdb/helix-foundry/backend/connector"
	"github.com/helixdb/helix-foundry/backend/pkg/log"
	"github.com/helixdb/helix-foundry/backend/store/model"
)

// countingPass counts the real sync engine's row writes and document offers.
type countingPass struct {
	connector.PassKind
	writes, wants, puts int
}

func (c *countingPass) SyncPass(ctx context.Context, src connector.Source, tables []connector.Table, rows map[string]connector.RowWriter, docs connector.DocumentWriter) ([]connector.Table, error) {
	wrapped := map[string]connector.RowWriter{}
	for name, w := range rows {
		wrapped[name] = countRows{RowWriter: w, n: &c.writes}
	}
	return c.PassKind.SyncPass(ctx, src, tables, wrapped, countDocs{DocumentWriter: docs, wants: &c.wants, puts: &c.puts})
}

func (c *countingPass) reset() { c.writes, c.wants, c.puts = 0, 0, 0 }

type countRows struct {
	connector.RowWriter
	n *int
}

func (c countRows) Write(row map[string]any) error {
	*c.n++
	return c.RowWriter.Write(row)
}

func (c countRows) WriteJSON(row []byte) error {
	*c.n++
	return c.RowWriter.WriteJSON(row)
}

type countDocs struct {
	connector.DocumentWriter
	wants, puts *int
}

func (c countDocs) Want(stream, id, version string) bool {
	*c.wants++
	return c.DocumentWriter.Want(stream, id, version)
}

func (c countDocs) Put(ctx context.Context, stream string, doc connector.Document) error {
	*c.puts++
	return c.DocumentWriter.Put(ctx, stream, doc)
}

func newLocalFixture(t *testing.T, base string, settings connector.LocalFilesSettings) (fixture, *countingPass) {
	t.Helper()
	return newLocalFixtureOpts(t, base, settings, connector.LocalFilesOptions{})
}

func newLocalFixtureOpts(t *testing.T, base string, settings connector.LocalFilesSettings, opts connector.LocalFilesOptions) (fixture, *countingPass) {
	t.Helper()
	raw, err := json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	f := newFixture(t, "http://unused", "local_files", string(raw), plan{code: "pro"})
	f.syncer.MaxRows = 10_000
	sealed, keyID, err := f.syncer.Keys.Seal([]byte{}, connector.SecretContext("conn-1"))
	if err != nil {
		t.Fatal(err)
	}
	f.store.connectors["conn-1"].SecretCiphertext = sealed
	f.store.connectors["conn-1"].SecretKeyID = keyID
	opts.SourcesBase = base
	if opts.MaxPerStream < 1 {
		opts.MaxPerStream = 1000
	}
	cat := connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err := cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := kind.Prepare(connector.Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	f.store.connectors["conn-1"].Config = prepared
	counter := &countingPass{PassKind: kind.(connector.PassKind)}
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	return f, counter
}

func localLogAttr(line, key string) string {
	re := regexp.MustCompile(`(?:^|\s)` + regexp.QuoteMeta(key) + `=(?:"([^"]*)"|(\S+))`)
	m := re.FindStringSubmatch(line)
	if len(m) == 0 {
		return ""
	}
	if m[1] != "" {
		return m[1]
	}
	return m[2]
}

func localPassLines(buf *bytes.Buffer) []string {
	var out []string
	for _, line := range strings.Split(buf.String(), "\n") {
		if strings.Contains(line, "msg=\"local files pass\"") || strings.Contains(line, "msg=local files pass") {
			out = append(out, line)
		}
	}
	return out
}

func localHeader(feed, rel, role string, at time.Time, body string) string {
	return fmt.Sprintf("Source: %s/%s\nModified: %s\nRole: %s\n\n%s", feed, rel, at.UTC().Truncate(time.Microsecond).Format("2006-01-02T15:04:05.000000Z"), role, body)
}

func fileAt(t *testing.T, path string) time.Time {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.ModTime().UTC().Truncate(time.Microsecond)
}

func writeAt(t *testing.T, path, body string, at time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if !at.IsZero() {
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
}

func heldText(t *testing.T, f fixture, stream, rel string) (string, string) {
	t.Helper()
	needle := "Source: notes/" + rel + "\n"
	for id, text := range f.held(t, stream) {
		if strings.Contains(text, needle) {
			return id, text
		}
	}
	t.Fatalf("no document for %s", rel)
	return "", ""
}

func docStoreID(f fixture, stream, externalID string) string {
	set := f.store.setOf(stream)
	if set == nil {
		return ""
	}
	for _, doc := range f.store.live(set.ID) {
		if doc.Source.ExternalID == externalID {
			return doc.ID
		}
	}
	return ""
}

func fileRow(t *testing.T, f fixture, rel string) map[string]any {
	t.Helper()
	key := f.store.tables["files"].S3Key
	for _, line := range lines(t, f.snapshots.objects[key]) {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		if row["relative_path"] == rel {
			return row
		}
	}
	t.Fatalf("no row %s", rel)
	return nil
}

// Tests 1 to 5 through the sync engine: a second full read writes every row
// and offers every document, and only a real change is stored again.
func TestLocalFilesSyncEngine(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	at := time.Date(2026, 3, 1, 12, 0, 0, 123456000, time.UTC)
	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha\n", at)
	writeAt(t, filepath.Join(notes, "beta.txt"), "beta\n", at)
	f, counter := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	res := f.run(t, "sync-1")
	if res.Mode != model.ConnectorSyncFull || counter.writes != 2 || counter.wants != 2 || counter.puts != 2 {
		t.Fatalf("first mode %s writes %d wants %d puts %d", res.Mode, counter.writes, counter.wants, counter.puts)
	}
	alphaID, alpha := heldText(t, f, "notes_text", "alpha.md")
	if alpha != localHeader("notes", "alpha.md", "unknown", fileAt(t, filepath.Join(notes, "alpha.md")), "alpha\n") {
		t.Fatalf("alpha = %q", alpha)
	}
	storeID := docStoreID(f, "notes_text", alphaID)
	counter.reset()
	res = f.run(t, "sync-2")
	if len(res.Changed) != 0 || counter.writes != 2 || counter.wants != 2 || counter.puts != 0 || docStoreID(f, "notes_text", alphaID) != storeID {
		t.Fatalf("second changed %v writes %d wants %d puts %d", res.Changed, counter.writes, counter.wants, counter.puts)
	}

	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", time.Time{})
	counter.reset()
	f.run(t, "sync-3")
	if counter.puts != 1 {
		t.Fatalf("edit puts %d", counter.puts)
	}
	if _, text := heldText(t, f, "notes_text", "alpha.md"); !strings.HasSuffix(text, "alpha edited\n") || !strings.Contains(text, "Source: notes/alpha.md\n") {
		t.Fatalf("edited = %q", text)
	}

	betaAt := fileAt(t, filepath.Join(notes, "beta.txt"))
	writeAt(t, filepath.Join(notes, "beta.txt"), "BETA\n", betaAt)
	counter.reset()
	f.run(t, "sync-4")
	if counter.puts != 1 {
		t.Fatalf("same-size puts %d", counter.puts)
	}
	if _, text := heldText(t, f, "notes_text", "beta.txt"); !strings.HasSuffix(text, "BETA\n") {
		t.Fatalf("beta = %q", text)
	}

	start := time.Date(2026, 3, 4, 1, 2, 3, 123456000, time.UTC)
	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", start)
	counter.reset()
	f.run(t, "sync-5")
	hash := fileRow(t, f, "alpha.md")["content_sha256"]
	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", start.Add(time.Second))
	counter.reset()
	f.run(t, "sync-6")
	if counter.puts != 1 || fileRow(t, f, "alpha.md")["content_sha256"] != hash {
		t.Fatalf("time puts %d hash %v", counter.puts, fileRow(t, f, "alpha.md")["content_sha256"])
	}
	moved := fileAt(t, filepath.Join(notes, "alpha.md"))
	id, text := heldText(t, f, "notes_text", "alpha.md")
	if !strings.Contains(text, "Modified: "+moved.Format("2006-01-02T15:04:05.000000Z")+"\n") {
		t.Fatalf("header %q", text)
	}
	if at := docAt(f, "notes_text", id); !at.Equal(moved) {
		t.Fatalf("stored at %s want %s", at, moved)
	}
	counter.reset()
	res = f.run(t, "sync-7")
	if counter.puts != 0 || len(res.Changed) != 0 {
		t.Fatalf("follow-up puts %d changed %v", counter.puts, res.Changed)
	}

	micro := time.Date(2026, 3, 4, 1, 2, 3, 123456000, time.UTC)
	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", micro)
	f.run(t, "sync-8")
	hash = fileRow(t, f, "alpha.md")["content_sha256"]
	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", micro.Add(time.Microsecond))
	counter.reset()
	f.run(t, "sync-9")
	microAt := fileAt(t, filepath.Join(notes, "alpha.md"))
	id, text = heldText(t, f, "notes_text", "alpha.md")
	if counter.puts != 1 || fileRow(t, f, "alpha.md")["content_sha256"] != hash || !strings.Contains(text, localStamp(microAt)) || !docAt(f, "notes_text", id).Equal(microAt) {
		t.Fatalf("micro puts %d text %q at %s", counter.puts, text, docAt(f, "notes_text", id))
	}
	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", microAt.Add(100*time.Nanosecond))
	counter.reset()
	res = f.run(t, "sync-10")
	if counter.puts != 0 || len(res.Changed) != 0 || fileAt(t, filepath.Join(notes, "alpha.md")) != microAt {
		t.Fatalf("sub-micro puts %d changed %v at %s", counter.puts, res.Changed, fileAt(t, filepath.Join(notes, "alpha.md")))
	}

	writeAt(t, filepath.Join(notes, "alpha.md"), "alpha\n", time.Time{})
	counter.reset()
	f.run(t, "sync-11")
	if _, text = heldText(t, f, "notes_text", "alpha.md"); !strings.HasSuffix(text, "alpha\n") || counter.puts != 1 {
		t.Fatalf("restored puts %d %q", counter.puts, text)
	}
}

func localStamp(at time.Time) string {
	return at.UTC().Truncate(time.Microsecond).Format("2006-01-02T15:04:05.000000Z")
}

func docAt(f fixture, stream, externalID string) time.Time {
	set := f.store.setOf(stream)
	for _, doc := range f.store.live(set.ID) {
		if doc.Source.ExternalID == externalID {
			return doc.Source.At
		}
	}
	return time.Time{}
}

func TestLocalFilesRenameRemoves(t *testing.T) {
	base := t.TempDir()
	old := filepath.Join(base, "notes", "old-name.md")
	writeAt(t, old, "body\n", time.Time{})
	f, _ := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	oldID, _ := heldText(t, f, "notes_text", "old-name.md")
	if err := os.Rename(old, filepath.Join(base, "notes", "new-name.md")); err != nil {
		t.Fatal(err)
	}
	f.run(t, "sync-2")
	if _, text := heldText(t, f, "notes_text", "new-name.md"); !strings.HasSuffix(text, "body\n") {
		t.Fatalf("new = %q", text)
	}
	if live := f.held(t, "notes_text"); live[oldID] != "" || len(live) != 1 {
		t.Fatalf("held %#v", live)
	}
}

func TestLocalFilesPartialBatch(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	for i := range 100 {
		writeAt(t, filepath.Join(notes, fmt.Sprintf("b%03d.md", i)), "v1\n", time.Time{})
	}
	locked := filepath.Join(notes, "m-zephyr-quoll.md")
	held := filepath.Join(notes, "z-held.md")
	writeAt(t, locked, "locked\n", time.Time{})
	writeAt(t, held, "held\n", time.Time{})
	f, counter := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	heldID, heldText0 := heldText(t, f, "notes_text", "z-held.md")
	heldStore := docStoreID(f, "notes_text", heldID)
	if !strings.HasSuffix(heldText0, "held\n") || heldStore == "" {
		t.Fatalf("held %q", heldText0)
	}
	for i := range 100 {
		writeAt(t, filepath.Join(notes, fmt.Sprintf("b%03d.md", i)), "v2\n", time.Time{})
	}
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o644) })
	counter.reset()
	_, err := f.syncer.Run(context.Background(), newSync("sync-2"))
	if err == nil {
		t.Fatal("locked file was readable")
	}
	if strings.Contains(err.Error(), "zephyr-quoll") {
		t.Fatalf("error leaked the name: %v", err)
	}
	if _, text := heldText(t, f, "notes_text", "z-held.md"); text != heldText0 || docStoreID(f, "notes_text", heldID) != heldStore {
		t.Fatalf("held changed %q", text)
	}
	if _, text := heldText(t, f, "notes_text", "b000.md"); !strings.HasSuffix(text, "v2\n") {
		t.Fatalf("updated batch = %q", text)
	}
	if err := os.Chmod(locked, 0o644); err != nil {
		t.Fatal(err)
	}
	counter.reset()
	f.run(t, "sync-3")
	seen := map[string]int{}
	for _, text := range f.held(t, "notes_text") {
		switch {
		case strings.HasSuffix(text, "v2\n"):
			seen["v2"]++
		case strings.HasSuffix(text, "held\n"):
			seen["held"]++
		case strings.HasSuffix(text, "locked\n"):
			seen["locked"]++
		default:
			t.Fatalf("unexpected %q", text)
		}
	}
	if seen["v2"] != 100 || seen["held"] != 1 || seen["locked"] != 1 || len(f.held(t, "notes_text")) != 102 {
		t.Fatalf("converged %#v", seen)
	}
}

// Test 20 through the sync engine: a held document whose file becomes
// invalid UTF-8 is removed, and later syncs still succeed.
func TestLocalFilesNotUTF8Removed(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeAt(t, filepath.Join(notes, "keep.md"), "keep\n", time.Time{})
	bad := filepath.Join(notes, "later.md")
	writeAt(t, bad, "fine\n", time.Time{})
	f, _ := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	badID, _ := heldText(t, f, "notes_text", "later.md")
	if _, text := heldText(t, f, "notes_text", "keep.md"); !strings.HasSuffix(text, "keep\n") || badID == "" {
		t.Fatal("first sync")
	}
	if err := os.WriteFile(bad, []byte{0x48, 0x65, 0x6c, 0x6c, 0xf6}, 0o644); err != nil {
		t.Fatal(err)
	}
	f.run(t, "sync-2")
	live := f.held(t, "notes_text")
	if live[badID] != "" || len(live) != 1 {
		t.Fatalf("held %#v", live)
	}
	if _, text := heldText(t, f, "notes_text", "keep.md"); !strings.HasSuffix(text, "keep\n") {
		t.Fatalf("keep = %q", text)
	}
	if rowStill(t, f, "later.md") {
		t.Fatal("invalid file still has a row")
	}
	f.run(t, "sync-3")
	if live = f.held(t, "notes_text"); live[badID] != "" || len(live) != 1 {
		t.Fatalf("later sync held %#v", live)
	}
}

func rowStill(t *testing.T, f fixture, rel string) bool {
	t.Helper()
	key := f.store.tables["files"].S3Key
	for _, line := range lines(t, f.snapshots.objects[key]) {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		if row["relative_path"] == rel {
			return true
		}
	}
	return false
}

func TestLocalFilesReportEngineReadFail(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	for i := range 100 {
		writeAt(t, filepath.Join(notes, fmt.Sprintf("b%03d.md", i)), "v1\n", time.Time{})
	}
	lockedRel := "m-zephyr-quoll.md"
	heldRel := "z-held.md"
	writeAt(t, filepath.Join(notes, lockedRel), "locked\n", time.Time{})
	writeAt(t, filepath.Join(notes, heldRel), "held\n", time.Time{})
	openErr := errors.New("refused by test hook")
	opts := connector.LocalFilesOptions{
		Open: func(path string) (connector.LocalFile, error) {
			if filepath.Base(path) == lockedRel {
				return nil, openErr
			}
			return os.Open(path)
		},
	}
	f, counter := newLocalFixtureOpts(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}}, connector.LocalFilesOptions{})
	f.run(t, "sync-1")
	heldID, heldText0 := heldText(t, f, "notes_text", heldRel)
	heldStore := docStoreID(f, "notes_text", heldID)
	for i := range 100 {
		writeAt(t, filepath.Join(notes, fmt.Sprintf("b%03d.md", i)), "v2\n", time.Time{})
	}
	writeAt(t, filepath.Join(notes, lockedRel), "locked-v2\n", time.Time{})
	writeAt(t, filepath.Join(notes, heldRel), "held-v2\n", time.Time{})

	// Rebuild catalog with the refusing open hook while keeping held state.
	raw := f.store.connectors["conn-1"].Config
	opts.SourcesBase = base
	opts.MaxPerStream = 1000
	opts.Open = func(path string) (connector.LocalFile, error) {
		if filepath.Base(path) == lockedRel {
			return nil, openErr
		}
		return os.Open(path)
	}
	cat := connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err := cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter.PassKind = kind.(connector.PassKind)
	f.syncer.Catalog = connector.NewCatalogOf(counter)

	var buf bytes.Buffer
	ctx := log.Into(context.Background(), slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	counter.reset()
	_, err = f.syncer.Run(ctx, newSync("sync-2"))
	if err == nil {
		t.Fatal("expected read failure")
	}
	passes := localPassLines(&buf)
	if len(passes) != 1 || localLogAttr(passes[0], "complete") != "false" || localLogAttr(passes[0], "stage") != "read" {
		t.Fatalf("pass lines %v\n%s", passes, buf.String())
	}
	if localLogAttr(passes[0], "rows") == "0" {
		t.Fatalf("expected rows written before failure: %s", passes[0])
	}
	if _, text := heldText(t, f, "notes_text", heldRel); text != heldText0 || docStoreID(f, "notes_text", heldID) != heldStore {
		t.Fatalf("held changed %q", text)
	}
	if _, text := heldText(t, f, "notes_text", "b000.md"); !strings.HasSuffix(text, "v2\n") {
		t.Fatalf("batch not published %q", text)
	}
	_ = raw
}

func TestLocalFilesReportEngineBeforePass(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeAt(t, filepath.Join(notes, "keep.md"), "keep\n", time.Time{})
	f, _ := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	keepID, keepText0 := heldText(t, f, "notes_text", "keep.md")
	if err := os.RemoveAll(notes); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	ctx := log.Into(context.Background(), slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	_, err := f.syncer.Run(ctx, newSync("sync-2"))
	if err == nil {
		t.Fatal("expected missing feed failure")
	}
	if len(localPassLines(&buf)) != 0 {
		t.Fatalf("unexpected pass line %s", buf.String())
	}
	if _, text := heldText(t, f, "notes_text", "keep.md"); text != keepText0 || docStoreID(f, "notes_text", keepID) == "" {
		t.Fatalf("held changed %q", text)
	}
}

func TestLocalFilesReportEngineEmptyFile(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	keep := filepath.Join(notes, "keep.md")
	gone := filepath.Join(notes, "gone.md")
	writeAt(t, keep, "keep\n", time.Time{})
	writeAt(t, gone, "gone\n", time.Time{})
	f, counter := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	goneID, _ := heldText(t, f, "notes_text", "gone.md")
	if err := os.WriteFile(gone, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	counter.reset()
	f.run(t, "sync-2")
	if rowStill(t, f, "gone.md") {
		t.Fatal("empty file still has a row")
	}
	live := f.held(t, "notes_text")
	if live[goneID] != "" || len(live) != 1 {
		t.Fatalf("held %#v", live)
	}
	if _, text := heldText(t, f, "notes_text", "keep.md"); !strings.HasSuffix(text, "keep\n") {
		t.Fatalf("keep %q", text)
	}
}

func TestLocalFilesReportEngineEmptyLast(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	only := filepath.Join(notes, "only.md")
	writeAt(t, only, "only\n", time.Time{})
	f, counter := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	onlyID, onlyText := heldText(t, f, "notes_text", "only.md")
	if err := os.WriteFile(only, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	counter.reset()
	_, err := f.syncer.Run(context.Background(), newSync("sync-2"))
	if err == nil || !strings.Contains(err.Error(), "has no files") {
		t.Fatalf("err %v", err)
	}
	if counter.writes != 0 || counter.wants != 0 || counter.puts != 0 {
		t.Fatalf("writes %d wants %d puts %d", counter.writes, counter.wants, counter.puts)
	}
	if _, text := heldText(t, f, "notes_text", "only.md"); text != onlyText || docStoreID(f, "notes_text", onlyID) == "" {
		t.Fatalf("held changed %q", text)
	}
}

func TestLocalFilesReportEngineEmptyAllowed(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	only := filepath.Join(notes, "only.md")
	writeAt(t, only, "only\n", time.Time{})
	writeAt(t, filepath.Join(notes, ".foundry-source"), "marker\n", time.Time{})
	settings := connector.LocalFilesSettings{AllowEmpty: true, Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}}
	f, _ := newLocalFixture(t, base, settings)
	f.run(t, "sync-1")
	onlyID, _ := heldText(t, f, "notes_text", "only.md")
	if err := os.Remove(only); err != nil {
		t.Fatal(err)
	}
	f.run(t, "sync-2")
	live := f.held(t, "notes_text")
	if live[onlyID] != "" || len(live) != 0 {
		t.Fatalf("held %#v", live)
	}
}

func TestLocalFilesReportEngineEmptyAfterRead(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	only := filepath.Join(notes, "only.md")
	writeAt(t, only, "only\n", time.Time{})
	f, _ := newLocalFixture(t, base, connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}})
	f.run(t, "sync-1")
	onlyID, onlyText := heldText(t, f, "notes_text", "only.md")
	if err := os.WriteFile(only, []byte{0xff, 0xfe}, 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := f.syncer.Run(context.Background(), newSync("sync-2"))
	if err == nil || !strings.Contains(err.Error(), "has no files") {
		t.Fatalf("err %v", err)
	}
	if _, text := heldText(t, f, "notes_text", "only.md"); text != onlyText || docStoreID(f, "notes_text", onlyID) == "" {
		t.Fatalf("held changed %q", text)
	}
	writeAt(t, filepath.Join(notes, ".foundry-source"), "marker\n", time.Time{})
	settings := connector.LocalFilesSettings{AllowEmpty: true, Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1}}}
	raw, err := json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	f.store.connectors["conn-1"].Config = raw
	f2, _ := newLocalFixture(t, base, settings)
	// Keep documents from f in f2's store by reusing f with updated settings and catalog.
	cat := connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(connector.LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000})
	kind, err := cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := kind.Prepare(connector.Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	f.store.connectors["conn-1"].Config = prepared
	counter := &countingPass{PassKind: kind.(connector.PassKind)}
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	f.run(t, "sync-3")
	live := f.held(t, "notes_text")
	if live[onlyID] != "" || len(live) != 0 {
		t.Fatalf("held %#v", live)
	}
	_ = f2
}

const madeUpPDF = "%PDF-1.4\nmade-up pdf body\n"

func pdfExternalID(t *testing.T, f fixture, rel string) string {
	t.Helper()
	row := fileRow(t, f, rel)
	return row["id"].(string)
}

// Test 8 through the sync engine: a zero-byte PDF beside one other file.
func TestLocalFilesPDFEmptyEngine(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeAt(t, filepath.Join(notes, "page.md"), "page\n", time.Time{})
	writeAt(t, filepath.Join(notes, "empty.pdf"), "", time.Time{})
	settings := connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1, PdfBuckets: 1}}}
	f, _ := newLocalFixture(t, base, settings)
	f.run(t, "sync-1")
	if rowStill(t, f, "empty.pdf") {
		t.Fatal("empty pdf has a row")
	}
	if _, text := heldText(t, f, "notes_text", "page.md"); !strings.HasSuffix(text, "page\n") {
		t.Fatalf("page %q", text)
	}
	f.run(t, "sync-2")
	if rowStill(t, f, "empty.pdf") {
		t.Fatal("empty pdf has a row after second sync")
	}
	if _, text := heldText(t, f, "notes_text", "page.md"); !strings.HasSuffix(text, "page\n") {
		t.Fatalf("page after second %q", text)
	}
}

// Tests 1–4 through the sync engine for PDFs.
func TestLocalFilesPDFSyncEngine(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	at := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	writeAt(t, filepath.Join(notes, "page.md"), "page\n", at)
	writeAt(t, filepath.Join(notes, "guide.pdf"), madeUpPDF, at)
	settings := connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1, PdfBuckets: 1}}}
	f, counter := newLocalFixture(t, base, settings)
	res := f.run(t, "sync-1")
	if res.Mode != model.ConnectorSyncFull || counter.writes != 2 || counter.puts != 2 {
		t.Fatalf("first mode %s writes %d puts %d", res.Mode, counter.writes, counter.puts)
	}
	pdfID := pdfExternalID(t, f, "guide.pdf")
	pdfText := f.held(t, "notes_pdf")[pdfID]
	if pdfText != madeUpPDF {
		t.Fatalf("pdf text %q", pdfText)
	}
	if _, text := heldText(t, f, "notes_text", "page.md"); !strings.HasSuffix(text, "page\n") {
		t.Fatalf("page %q", text)
	}
	storeID := docStoreID(f, "notes_pdf", pdfID)
	counter.reset()
	res = f.run(t, "sync-2")
	if len(res.Changed) != 0 || counter.writes != 2 || counter.puts != 0 || docStoreID(f, "notes_pdf", pdfID) != storeID {
		t.Fatalf("second changed %v writes %d puts %d", res.Changed, counter.writes, counter.puts)
	}

	edited := madeUpPDF + "edited\n"
	writeAt(t, filepath.Join(notes, "guide.pdf"), edited, time.Time{})
	counter.reset()
	f.run(t, "sync-3")
	if counter.puts != 1 || f.held(t, "notes_pdf")[pdfID] != edited {
		t.Fatalf("edit puts %d text %q", counter.puts, f.held(t, "notes_pdf")[pdfID])
	}
	storeID = docStoreID(f, "notes_pdf", pdfID)

	start := time.Date(2026, 6, 2, 1, 2, 3, 123456000, time.UTC)
	writeAt(t, filepath.Join(notes, "guide.pdf"), edited, start)
	f.run(t, "sync-4")
	hash := fileRow(t, f, "guide.pdf")["content_sha256"]
	writeAt(t, filepath.Join(notes, "guide.pdf"), edited, start.Add(time.Second))
	counter.reset()
	f.run(t, "sync-5")
	moved := fileAt(t, filepath.Join(notes, "guide.pdf"))
	if counter.puts != 1 || fileRow(t, f, "guide.pdf")["content_sha256"] != hash {
		t.Fatalf("time puts %d hash %v", counter.puts, fileRow(t, f, "guide.pdf")["content_sha256"])
	}
	if !docAt(f, "notes_pdf", pdfID).Equal(moved) {
		t.Fatalf("stored at %s want %s", docAt(f, "notes_pdf", pdfID), moved)
	}
	if docStoreID(f, "notes_pdf", pdfID) != storeID {
		t.Fatal("time-only change replaced the document instead of updating in place")
	}

	if err := os.Rename(filepath.Join(notes, "guide.pdf"), filepath.Join(notes, "renamed.pdf")); err != nil {
		t.Fatal(err)
	}
	counter.reset()
	f.run(t, "sync-6")
	live := f.held(t, "notes_pdf")
	if live[pdfID] != "" {
		t.Fatalf("old pdf still held %#v", live)
	}
	newID := pdfExternalID(t, f, "renamed.pdf")
	if live[newID] != edited || len(live) != 1 {
		t.Fatalf("held after rename %#v", live)
	}
}

// Test 20: PDF grows or empties mid-pass with an only list; held state is kept.
func TestLocalFilesPDFMidReadOnly(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	path := filepath.Join(notes, "guide.pdf")
	writeAt(t, path, madeUpPDF, time.Time{})
	settings := connector.LocalFilesSettings{
		Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1, PdfBuckets: 1}},
		Only:  []connector.LocalFilesOnly{{Feed: "notes", Path: "guide.pdf"}},
	}
	const limit int64 = 40
	f, _ := newLocalFixtureOpts(t, base, settings, connector.LocalFilesOptions{MaxPDFBytes: limit})
	f.run(t, "sync-1")
	pdfID := pdfExternalID(t, f, "guide.pdf")
	held := f.held(t, "notes_pdf")[pdfID]
	rowBefore := fileRow(t, f, "guide.pdf")

	grow := func(path string) (connector.LocalFile, error) {
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		if filepath.Base(path) == "guide.pdf" {
			huge := madeUpPDF + strings.Repeat("Z", int(limit*4))
			if err := os.WriteFile(path, []byte(huge), 0o644); err != nil {
				f.Close()
				return nil, err
			}
		}
		return f, nil
	}
	opts := connector.LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: limit, Open: grow}
	cat := connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err := cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter := &countingPass{PassKind: kind.(connector.PassKind)}
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	_, err = f.syncer.Run(context.Background(), newSync("sync-2"))
	if err == nil {
		t.Fatal("expected failure when only PDF grew")
	}
	if f.held(t, "notes_pdf")[pdfID] != held {
		t.Fatalf("held changed")
	}
	if fileRow(t, f, "guide.pdf")["content_sha256"] != rowBefore["content_sha256"] {
		t.Fatal("table changed on failed pass")
	}

	writeAt(t, path, madeUpPDF, time.Time{})
	opts.Open = nil
	cat = connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err = cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter.PassKind = kind.(connector.PassKind)
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	counter.reset()
	f.run(t, "sync-3")
	live := f.held(t, "notes_pdf")
	if len(live) != 1 || live[pdfID] != madeUpPDF {
		t.Fatalf("after restore %#v", live)
	}

	emptyOpen := func(p string) (connector.LocalFile, error) {
		f, err := os.Open(p)
		if err != nil {
			return nil, err
		}
		if filepath.Base(p) == "guide.pdf" {
			if err := os.WriteFile(p, nil, 0o644); err != nil {
				f.Close()
				return nil, err
			}
		}
		return f, nil
	}
	opts.Open = emptyOpen
	cat = connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err = cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter.PassKind = kind.(connector.PassKind)
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	_, err = f.syncer.Run(context.Background(), newSync("sync-4"))
	if err == nil {
		t.Fatal("expected failure when only PDF emptied")
	}
	if f.held(t, "notes_pdf")[pdfID] != madeUpPDF {
		t.Fatal("held lost on empty mid-read")
	}
}

// Test 21: mid-read without only — leave out with another file; fail when alone.
func TestLocalFilesPDFMidReadLeaveOut(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	path := filepath.Join(notes, "guide.pdf")
	writeAt(t, filepath.Join(notes, "page.md"), "page\n", time.Time{})
	writeAt(t, path, madeUpPDF, time.Time{})
	settings := connector.LocalFilesSettings{Feeds: []connector.LocalFilesFeed{{Name: "notes", Buckets: 1, PdfBuckets: 1}}}
	const limit int64 = 40
	f, _ := newLocalFixtureOpts(t, base, settings, connector.LocalFilesOptions{MaxPDFBytes: limit})
	f.run(t, "sync-1")
	pdfID := pdfExternalID(t, f, "guide.pdf")

	grow := func(p string) (connector.LocalFile, error) {
		file, err := os.Open(p)
		if err != nil {
			return nil, err
		}
		if filepath.Base(p) == "guide.pdf" {
			huge := madeUpPDF + strings.Repeat("Z", int(limit*4))
			if err := os.WriteFile(p, []byte(huge), 0o644); err != nil {
				file.Close()
				return nil, err
			}
		}
		return file, nil
	}
	opts := connector.LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: limit, Open: grow}
	cat := connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err := cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter := &countingPass{PassKind: kind.(connector.PassKind)}
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	f.run(t, "sync-2")
	live := f.held(t, "notes_pdf")
	if live[pdfID] != "" {
		t.Fatalf("pdf should be removed %#v", live)
	}
	if _, text := heldText(t, f, "notes_text", "page.md"); !strings.HasSuffix(text, "page\n") {
		t.Fatalf("page %q", text)
	}

	// Alone in the feed: restore PDF, remove page, sync to hold only PDF, then grow.
	writeAt(t, path, madeUpPDF, time.Time{})
	if err := os.Remove(filepath.Join(notes, "page.md")); err != nil {
		t.Fatal(err)
	}
	opts.Open = nil
	cat = connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err = cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter.PassKind = kind.(connector.PassKind)
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	f.run(t, "sync-3")
	pdfID = pdfExternalID(t, f, "guide.pdf")
	held := f.held(t, "notes_pdf")[pdfID]
	opts.Open = grow
	cat = connector.NewCatalog(connector.DefaultEndpoints(), connector.Guard{}, connector.S3Options{}, connector.EventsOptions{}).
		WithLocalFiles(opts)
	kind, err = cat.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	counter.PassKind = kind.(connector.PassKind)
	f.syncer.Catalog = connector.NewCatalogOf(counter)
	_, err = f.syncer.Run(context.Background(), newSync("sync-4"))
	if err == nil || !strings.Contains(err.Error(), "has no files") {
		t.Fatalf("err %v", err)
	}
	if f.held(t, "notes_pdf")[pdfID] != held {
		t.Fatal("held pdf lost when feed emptied mid-read")
	}
}

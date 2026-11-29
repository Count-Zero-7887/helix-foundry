package connector

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/helixdb/helix-foundry/backend/pkg/log"
)

func TestLocalFilesRegistered(t *testing.T) {
	names := KindNames()
	if names[len(names)-1] != "events" || !slices.Contains(names, "local_files") {
		t.Fatalf("kinds = %v", names)
	}
	base := t.TempDir()
	orig := NewCatalog(Endpoints{}, Guard{}, S3Options{}, EventsOptions{})
	wired := orig.WithLocalFiles(LocalFilesOptions{SourcesBase: base, MaxPerStream: 3, Exclude: map[string][]string{"notes": {"secret"}}})
	before, err := orig.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	after, err := wired.Kind("local_files")
	if err != nil {
		t.Fatal(err)
	}
	if before.(*localFilesKind).sourcesBase() != "/sources" || before.(*localFilesKind).cap() != 1000 {
		t.Fatalf("default kind = base %s cap %d", before.(*localFilesKind).sourcesBase(), before.(*localFilesKind).cap())
	}
	if after.(*localFilesKind).sourcesBase() != base || after.(*localFilesKind).cap() != 3 || after.(*localFilesKind).opts.Exclude["notes"][0] != "secret" {
		t.Fatalf("wired kind = %+v", after.(*localFilesKind).opts)
	}
	if after.(*localFilesKind).Name() != "local_files" || after.(*localFilesKind).DisplayName() != "Local files" || after.(*localFilesKind).Hint("secret") != "" {
		t.Fatal("name, display or hint")
	}
}

type localDocs struct {
	held  map[string]string
	wants int
	puts  []localPut
}

type localPut struct {
	stream string
	doc    Document
}

func (d *localDocs) Want(stream, id, version string) bool {
	d.wants++
	return d.held[stream+"\x00"+id] != version
}

func (d *localDocs) Put(_ context.Context, stream string, doc Document) error {
	if d.held == nil {
		d.held = map[string]string{}
	}
	d.held[stream+"\x00"+doc.ExternalID] = doc.Version
	d.puts = append(d.puts, localPut{stream: stream, doc: doc})
	return nil
}

func (d *localDocs) Drop(string, string) error { return nil }

func (d *localDocs) Held(stream, id string) (string, bool) {
	v, ok := d.held[stream+"\x00"+id]
	return v, ok
}

func (d *localDocs) Paused(string) bool { return false }

func (d *localDocs) reset() { d.wants, d.puts = 0, nil }

func filesKind(base string, cap int, exclude map[string][]string) *localFilesKind {
	return &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: cap, Exclude: exclude}}
}

func writeFileAt(t *testing.T, path, body string, at time.Time) {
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

func fileInstant(t *testing.T, path string) time.Time {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.ModTime().UTC().Truncate(time.Microsecond)
}

func syncFiles(t *testing.T, k *localFilesKind, settings LocalFilesSettings, docs *localDocs) []map[string]any {
	t.Helper()
	rows, err := syncFilesResult(k, settings, docs)
	if err != nil {
		t.Fatal(err)
	}
	return rows
}

func syncFilesResult(k *localFilesKind, settings LocalFilesSettings, docs *localDocs) ([]map[string]any, error) {
	raw, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	sink := &rowSink{}
	docs.reset()
	_, err = k.SyncPass(context.Background(), Source{Settings: raw}, []Table{{Name: "files"}}, map[string]RowWriter{"files": sink}, docs)
	return sink.rows, err
}

func rowsByPath(rows []map[string]any) map[string]map[string]any {
	out := map[string]map[string]any{}
	for _, row := range rows {
		out[row["relative_path"].(string)] = row
	}
	return out
}

func shaHex(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func printableID(s string) bool {
	if s == "" || len(s) > 255 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] <= ' ' || s[i] > '~' {
			return false
		}
	}
	return true
}

func notesSettings(roles ...LocalFilesRole) LocalFilesSettings {
	return LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1, Roles: roles}}}
}

// Tests 1 to 5 with a stand-in writer: every file is offered on every full
// sync, an unchanged file is not put again, and content, time and a restored
// body each replace the stored text under the same id.
func TestLocalFilesSyncStandIn(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	at := time.Date(2026, 3, 1, 12, 0, 0, 123456000, time.UTC)
	writeFileAt(t, filepath.Join(notes, "alpha.md"), "alpha\n", at)
	writeFileAt(t, filepath.Join(notes, "beta.txt"), "beta\n", at)
	writeFileAt(t, filepath.Join(notes, "gamma.markdown"), "gamma\n", at)
	writeFileAt(t, filepath.Join(notes, "skip.pdf"), "not text\n", at)
	writeFileAt(t, filepath.Join(notes, "sub", "delta.md"), "delta\n", at)
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := notesSettings()
	rows := syncFiles(t, k, settings, docs)
	if len(rows) != 4 || len(docs.puts) != 4 || docs.wants != 4 {
		t.Fatalf("rows %d puts %d wants %d", len(rows), len(docs.puts), docs.wants)
	}
	got := rowsByPath(rows)
	if _, ok := got["skip.pdf"]; ok {
		t.Fatal("a pdf was imported")
	}
	for _, rel := range []string{"alpha.md", "beta.txt", "gamma.markdown", "sub/delta.md"} {
		row := got[rel]
		body := strings.TrimSuffix(rel, filepath.Ext(rel))
		if rel == "sub/delta.md" {
			body = "delta\n"
		} else {
			body = strings.TrimSuffix(filepath.Base(rel), filepath.Ext(rel)) + "\n"
		}
		id := localFileID("notes", "unknown", rel)
		if row["id"] != id || row["feed"] != "notes" || row["role"] != "unknown" || row["content_sha256"] != shaHex(body) || row["derived"] != false {
			t.Fatalf("%s row = %#v", rel, row)
		}
		if !printableID(id) || len(id) > 255 {
			t.Fatalf("id %q", id)
		}
		var put *localPut
		for i := range docs.puts {
			if docs.puts[i].doc.ExternalID == id {
				put = &docs.puts[i]
			}
		}
		if put == nil || put.stream != "notes_text" || put.doc.URL != "" || put.doc.Title != filepath.Base(rel) {
			t.Fatalf("%s put = %+v", rel, put)
		}
		wantText := localFileText("notes", rel, "unknown", fileInstant(t, filepath.Join(base, "notes", rel)), []byte(body))
		if !bytes.Equal(put.doc.Text, wantText) || !put.doc.At.Equal(fileInstant(t, filepath.Join(base, "notes", rel))) {
			t.Fatalf("%s text or time", rel)
		}
		if len(put.doc.Version) < 4 || len(put.doc.Version) > 128 || !strings.HasPrefix(put.doc.Version, "r1.") {
			t.Fatalf("version %q", put.doc.Version)
		}
	}
	first := append([]map[string]any{}, rows...)
	rows = syncFiles(t, k, settings, docs)
	if len(rows) != 4 || docs.wants != 4 || len(docs.puts) != 0 {
		t.Fatalf("second sync rows %d wants %d puts %d", len(rows), docs.wants, len(docs.puts))
	}
	if got, want := marshalRows(t, rows), marshalRows(t, first); got != want {
		t.Fatalf("second rows = %s", got)
	}

	// An in-place edit keeps the id and the stream and stores the new text.
	writeFileAt(t, filepath.Join(notes, "alpha.md"), "alpha edited\n", time.Time{})
	rows = syncFiles(t, k, settings, docs)
	if len(docs.puts) != 1 || docs.puts[0].doc.ExternalID != localFileID("notes", "unknown", "alpha.md") || docs.puts[0].stream != "notes_text" {
		t.Fatalf("edit put = %+v", docs.puts)
	}
	if !bytes.HasSuffix(docs.puts[0].doc.Text, []byte("alpha edited\n")) {
		t.Fatalf("stored = %q", docs.puts[0].doc.Text)
	}

	// Same size, same modification time, different bytes: the new text is stored.
	restored := fileInstant(t, filepath.Join(notes, "beta.txt"))
	writeFileAt(t, filepath.Join(notes, "beta.txt"), "BETA\n", restored)
	rows = syncFiles(t, k, settings, docs)
	if len(docs.puts) != 1 || !bytes.HasSuffix(docs.puts[0].doc.Text, []byte("BETA\n")) || docs.puts[0].doc.ExternalID != localFileID("notes", "unknown", "beta.txt") {
		t.Fatalf("same-size edit = %+v %q", docs.puts, docs.puts[0].doc.Text)
	}
	if rowsByPath(rows)["beta.txt"]["content_sha256"] != shaHex("BETA\n") {
		t.Fatal("content hash did not follow the bytes")
	}

	// Restoring the earlier bytes keeps the id and the current bytes win.
	id := localFileID("notes", "unknown", "alpha.md")
	writeFileAt(t, filepath.Join(notes, "alpha.md"), "alpha\n", time.Time{})
	rows = syncFiles(t, k, settings, docs)
	if len(docs.puts) != 1 || docs.puts[0].doc.ExternalID != id || !bytes.HasSuffix(docs.puts[0].doc.Text, []byte("alpha\n")) {
		t.Fatalf("restored = %+v", docs.puts)
	}
}

func marshalRows(t *testing.T, rows []map[string]any) string {
	t.Helper()
	copied := append([]map[string]any{}, rows...)
	slices.SortFunc(copied, func(a, b map[string]any) int {
		return strings.Compare(a["relative_path"].(string), b["relative_path"].(string))
	})
	raw, err := json.Marshal(copied)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestLocalFilesTime(t *testing.T) {
	base := t.TempDir()
	path := filepath.Join(base, "notes", "when.md")
	start := time.Date(2026, 3, 1, 12, 0, 0, 123456000, time.UTC)
	writeFileAt(t, path, "when\n", start)
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := notesSettings()
	rows := syncFiles(t, k, settings, docs)
	hash := rowsByPath(rows)["when.md"]["content_sha256"]

	writeFileAt(t, path, "when\n", start.Add(time.Second))
	rows = syncFiles(t, k, settings, docs)
	moved := fileInstant(t, path)
	if len(docs.puts) != 1 || rowsByPath(rows)["when.md"]["content_sha256"] != hash {
		t.Fatalf("second put %d hash %v", len(docs.puts), rowsByPath(rows)["when.md"]["content_sha256"])
	}
	if rowsByPath(rows)["when.md"]["modified_at"] != localInstant(moved) || !docs.puts[0].doc.At.Equal(moved) || !bytes.Contains(docs.puts[0].doc.Text, []byte("Modified: "+localInstant(moved)+"\n")) {
		t.Fatalf("time row %v at %s text %q", rowsByPath(rows)["when.md"]["modified_at"], docs.puts[0].doc.At, docs.puts[0].doc.Text)
	}
	rows = syncFiles(t, k, settings, docs)
	if len(docs.puts) != 0 || docs.wants != 1 {
		t.Fatalf("follow-up puts %d wants %d", len(docs.puts), docs.wants)
	}
	if marshalRows(t, rows) == "" {
		t.Fatal("rows")
	}

	micro := time.Date(2026, 3, 1, 12, 0, 0, 123456000, time.UTC)
	writeFileAt(t, path, "when\n", micro)
	syncFiles(t, k, settings, docs)
	writeFileAt(t, path, "when\n", micro.Add(time.Microsecond))
	rows = syncFiles(t, k, settings, docs)
	microAt := fileInstant(t, path)
	if len(docs.puts) != 1 || rowsByPath(rows)["when.md"]["content_sha256"] != hash || !docs.puts[0].doc.At.Equal(microAt) || !bytes.Contains(docs.puts[0].doc.Text, []byte(localInstant(microAt))) {
		t.Fatalf("microsecond put %d at %s text %q", len(docs.puts), docs.puts[0].doc.At, docs.puts[0].doc.Text)
	}
	if rowsByPath(rows)["when.md"]["modified_at"] != localInstant(microAt) {
		t.Fatalf("row time %v", rowsByPath(rows)["when.md"]["modified_at"])
	}

	tiny := microAt.Add(100 * time.Nanosecond)
	writeFileAt(t, path, "when\n", tiny)
	before := rowsByPath(rows)["when.md"]["modified_at"]
	rows = syncFiles(t, k, settings, docs)
	if fileInstant(t, path) != microAt || len(docs.puts) != 0 || rowsByPath(rows)["when.md"]["modified_at"] != before {
		t.Fatalf("sub-micro puts %d time %v want %v", len(docs.puts), rowsByPath(rows)["when.md"]["modified_at"], before)
	}
}

func TestLocalFilesRenameAndRoles(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "old-name.md"), "body\n", time.Time{})
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	rows := syncFiles(t, k, notesSettings(), docs)
	oldID := rowsByPath(rows)["old-name.md"]["id"].(string)
	if err := os.Rename(filepath.Join(notes, "old-name.md"), filepath.Join(notes, "new-name.md")); err != nil {
		t.Fatal(err)
	}
	rows = syncFiles(t, k, notesSettings(), docs)
	newID := rowsByPath(rows)["new-name.md"]["id"].(string)
	if newID == oldID || rowsByPath(rows)["old-name.md"] != nil || newID != localFileID("notes", "unknown", "new-name.md") {
		t.Fatalf("old %s new %s rows %#v", oldID, newID, rows)
	}

	os.WriteFile(filepath.Join(notes, "root.md"), []byte("r\n"), 0o644)
	os.MkdirAll(filepath.Join(notes, "nest"), 0o755)
	os.WriteFile(filepath.Join(notes, "nest", "inner.md"), []byte("i\n"), 0o644)
	star := notesSettings(LocalFilesRole{Role: "page", Match: "*"})
	rows = syncFiles(t, k, star, docs)
	got := rowsByPath(rows)
	if got["root.md"]["role"] != "page" || got["nest/inner.md"]["role"] != "page" || got["new-name.md"]["role"] != "page" {
		t.Fatalf("roles %#v", got)
	}
	plain := filesKind(base, 1000, nil)
	rows = syncFiles(t, plain, notesSettings(), docs)
	if rowsByPath(rows)["root.md"]["role"] != "unknown" {
		t.Fatalf("no rules role = %v", rowsByPath(rows)["root.md"]["role"])
	}
}

func TestLocalFilesStreams(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "transcript.md"), "said\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, "other.md"), "other\n", time.Time{})
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := notesSettings(LocalFilesRole{Role: "transcript", Match: "transcript.md", Stream: "calls"})
	syncFiles(t, k, settings, docs)
	if len(docs.puts) != 2 {
		t.Fatalf("puts %d", len(docs.puts))
	}
	for _, put := range docs.puts {
		switch put.doc.Title {
		case "transcript.md":
			if put.stream != "notes_calls" {
				t.Fatalf("stream %s", put.stream)
			}
		case "other.md":
			if put.stream != "notes_text" {
				t.Fatalf("stream %s", put.stream)
			}
		default:
			t.Fatalf("title %s", put.doc.Title)
		}
	}
	shared := LocalFilesSettings{IncludeDerived: true, Feeds: []LocalFilesFeed{{Name: "meetings", Buckets: 1, Roles: []LocalFilesRole{
		{Role: "outline", Match: "outline-*.md", Stream: "generated", Derived: true},
		{Role: "notes", Match: "notes.md", Stream: "generated", Derived: true},
	}}}}
	os.MkdirAll(filepath.Join(base, "meetings"), 0o755)
	raw, err := k.Prepare(Source{Settings: localJSON(t, shared)})
	if err != nil {
		t.Fatal(err)
	}
	streams := k.Streams(Source{Settings: raw})
	var names []string
	for _, stream := range streams {
		if strings.HasPrefix(stream.Name, "meetings_") {
			names = append(names, stream.Name)
		}
	}
	if !slices.Contains(names, "meetings_generated") || !slices.Contains(names, "meetings_text") || slices.Contains(names, "meetings_derived") {
		t.Fatalf("streams %v", names)
	}
	if n := countName(names, "meetings_generated"); n != 1 {
		t.Fatalf("generated streams %d in %v", n, names)
	}

	refuse := func(settings LocalFilesSettings, want string) {
		t.Helper()
		_, err := k.Prepare(Source{Settings: localJSON(t, settings)})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want %q", err, want)
		}
	}
	feed := func(name string, buckets int, roles ...LocalFilesRole) LocalFilesFeed {
		return LocalFilesFeed{Name: name, Buckets: buckets, Roles: roles}
	}
	refuse(LocalFilesSettings{Feeds: []LocalFilesFeed{feed("notes", 1,
		LocalFilesRole{Role: "transcript", Match: "a.md", Stream: "calls"},
		LocalFilesRole{Role: "notes", Match: "b.md", Stream: "calls", Derived: true},
	)}}, "derived")
	for _, name := range []string{"text", "derived", "pdf", "text_1", "text_2"} {
		refuse(LocalFilesSettings{Feeds: []LocalFilesFeed{feed("notes", 1, LocalFilesRole{Role: "page", Match: "*", Stream: name})}}, "reserved")
	}
	refuse(LocalFilesSettings{Feeds: []LocalFilesFeed{
		feed("notes_calls", 1),
		feed("notes", 1, LocalFilesRole{Role: "page", Match: "*", Stream: "calls_text"}),
	}}, "notes_calls_text")
	os.MkdirAll(filepath.Join(base, "notes_calls"), 0o755)
}

func countName(names []string, name string) int {
	n := 0
	for _, got := range names {
		if got == name {
			n++
		}
	}
	return n
}

func localJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestLocalFilesDerived(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "outline.md"), "outline\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, "notes.md"), "notes\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, "plain.md"), "plain\n", time.Time{})
	roles := []LocalFilesRole{
		{Role: "outline", Match: "outline.md", Stream: "made", Derived: true},
		{Role: "notes", Match: "notes.md", Derived: true},
	}
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	rows := syncFiles(t, k, LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1, Roles: roles}}}, docs)
	if len(rows) != 1 || rowsByPath(rows)["plain.md"] == nil {
		t.Fatalf("derived leaked %#v", rows)
	}
	docs = &localDocs{}
	rows = syncFiles(t, k, LocalFilesSettings{IncludeDerived: true, Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1, Roles: roles}}}, docs)
	got := map[string]string{}
	for _, put := range docs.puts {
		got[put.doc.Title] = put.stream
	}
	if got["outline.md"] != "notes_made" || got["notes.md"] != "notes_derived" || got["plain.md"] != "notes_text" || len(rows) != 3 {
		t.Fatalf("streams %#v rows %d", got, len(rows))
	}
}

func TestLocalFilesOwnership(t *testing.T) {
	base := t.TempDir()
	child := filepath.Join(base, "child")
	broad := filepath.Join(base, "broad")
	writeFileAt(t, filepath.Join(child, "note.md"), "same-bytes", time.Time{})
	writeFileAt(t, filepath.Join(child, "copy.md"), "same-bytes", time.Time{})
	writeFileAt(t, filepath.Join(child, "generated.md"), "generated-note", time.Time{})
	writeFileAt(t, filepath.Join(broad, "plain.md"), "plain-note", time.Time{})
	if err := os.Symlink("../child", filepath.Join(broad, "child")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("child/note.md", filepath.Join(broad, "alias.md")); err != nil {
		t.Fatal(err)
	}
	exclude := map[string][]string{"broad": {"child"}}
	k := filesKind(base, 1000, exclude)
	docs := &localDocs{}
	childRoles := []LocalFilesRole{{Role: "note", Match: "generated.md", Derived: true}}
	both := LocalFilesSettings{IncludeDerived: true, Feeds: []LocalFilesFeed{
		{Name: "broad", Buckets: 1},
		{Name: "child", Buckets: 1, Roles: childRoles},
	}}
	rows := syncFiles(t, k, both, docs)
	got := rowsByPath(rows)
	if got["alias.md"] != nil || got["child/note.md"] != nil {
		t.Fatalf("broad imported the child %#v", got)
	}
	if got["note.md"]["feed"] != "child" || countPath(rows, "note.md") != 1 {
		t.Fatalf("note rows %#v", rows)
	}
	if got["note.md"]["content_sha256"] != got["copy.md"]["content_sha256"] || got["note.md"]["id"] == got["copy.md"]["id"] {
		t.Fatal("identical bytes did not stay two documents")
	}
	if got["generated.md"]["feed"] != "child" || got["generated.md"]["derived"] != true {
		t.Fatalf("generated %#v", got["generated.md"])
	}

	off := both
	off.IncludeDerived = false
	rows = syncFiles(t, k, off, docs)
	if rowsByPath(rows)["generated.md"] != nil {
		t.Fatal("generated note was imported")
	}

	broadOnly := LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "broad", Buckets: 1}}}
	docs = &localDocs{}
	rows = syncFiles(t, k, broadOnly, docs)
	if len(rows) != 1 || rows[0]["relative_path"] != "plain.md" || len(docs.puts) != 1 {
		t.Fatalf("broad only = %#v puts %d", rows, len(docs.puts))
	}

	writeFileAt(t, filepath.Join(broad, ".foundry-source"), "marker\n", time.Time{})
	onlyLink := LocalFilesSettings{AllowEmpty: true, Feeds: []LocalFilesFeed{{Name: "broad", Buckets: 1}}, Only: []LocalFilesOnly{{Feed: "broad", Path: "alias.md"}}}
	fresh := &localDocs{}
	rows, err := syncFilesResult(k, onlyLink, fresh)
	if err == nil || len(rows) != 0 || fresh.wants != 0 || len(fresh.puts) != 0 || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("only link err %v rows %d wants %d puts %d", err, len(rows), fresh.wants, len(fresh.puts))
	}
}

func countPath(rows []map[string]any, rel string) int {
	n := 0
	for _, row := range rows {
		if row["relative_path"] == rel {
			n++
		}
	}
	return n
}

func TestLocalFilesOnly(t *testing.T) {
	base := t.TempDir()
	writeFileAt(t, filepath.Join(base, "notes", "keep.md"), "keep\n", time.Time{})
	writeFileAt(t, filepath.Join(base, "notes", "drop.md"), "drop\n", time.Time{})
	writeFileAt(t, filepath.Join(base, "calls", "call.md"), "call\n", time.Time{})
	k := filesKind(base, 1000, nil)
	extra := LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1}}, Only: []LocalFilesOnly{{Feed: "calls", Path: "call.md"}}}
	if _, err := k.Prepare(Source{Settings: localJSON(t, extra)}); err == nil || !strings.Contains(err.Error(), "exactly") {
		t.Fatalf("extra feed err %v", err)
	}
	missing := LocalFilesSettings{AllowEmpty: true, Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1}, {Name: "calls", Buckets: 1}}, Only: []LocalFilesOnly{{Feed: "notes", Path: "keep.md"}}}
	if _, err := k.Prepare(Source{Settings: localJSON(t, missing)}); err == nil || !strings.Contains(err.Error(), "exactly") {
		t.Fatalf("missing feed err %v", err)
	}
	just := LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1}}, Only: []LocalFilesOnly{{Feed: "notes", Path: "keep.md"}}}
	if _, err := k.Prepare(Source{Settings: localJSON(t, just)}); err != nil {
		t.Fatal(err)
	}
	docs := &localDocs{}
	rows := syncFiles(t, k, LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1}, {Name: "calls", Buckets: 1}}}, docs)
	if len(rows) != 3 {
		t.Fatalf("empty only rows %d", len(rows))
	}
	rows = syncFiles(t, k, just, docs)
	if len(rows) != 1 || rows[0]["relative_path"] != "keep.md" {
		t.Fatalf("only rows %#v", rows)
	}
	writeFileAt(t, filepath.Join(base, "notes", ".foundry-source"), "marker\n", time.Time{})
	gone := just
	gone.AllowEmpty = true
	gone.Only = []LocalFilesOnly{{Feed: "notes", Path: "missing.md"}}
	fresh := &localDocs{}
	rows, err := syncFilesResult(k, gone, fresh)
	if err == nil || len(rows) != 0 || fresh.wants != 0 || len(fresh.puts) != 0 {
		t.Fatalf("missing only err %v rows %d wants %d", err, len(rows), fresh.wants)
	}
}

func TestLocalFilesPreflight(t *testing.T) {
	docs := &localDocs{}
	run := func(k *localFilesKind, settings LocalFilesSettings) error {
		t.Helper()
		docs = &localDocs{}
		rows, err := syncFilesResult(k, settings, docs)
		if len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
			t.Fatalf("writes rows %d wants %d puts %d err %v", len(rows), docs.wants, len(docs.puts), err)
		}
		return err
	}
	settings := notesSettings()

	t.Run("missing sources", func(t *testing.T) {
		base := t.TempDir()
		err := run(filesKind(filepath.Join(base, "missing"), 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "sources folder is missing") {
			t.Fatal(err)
		}
	})
	t.Run("missing feed", func(t *testing.T) {
		base := t.TempDir()
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "has no folder") {
			t.Fatal(err)
		}
	})
	t.Run("feed is a file", func(t *testing.T) {
		base := t.TempDir()
		if err := os.WriteFile(filepath.Join(base, "notes"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "not a directory") {
			t.Fatal(err)
		}
	})
	t.Run("feed symlink leaves", func(t *testing.T) {
		base := t.TempDir()
		outside := t.TempDir()
		if err := os.Mkdir(filepath.Join(outside, "real"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(outside, "real"), filepath.Join(base, "notes")); err != nil {
			t.Fatal(err)
		}
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "outside") {
			t.Fatal(err)
		}
	})
	t.Run("file symlink leaves", func(t *testing.T) {
		base := t.TempDir()
		outside := t.TempDir()
		writeFileAt(t, filepath.Join(outside, "secret.md"), "nope\n", time.Time{})
		writeFileAt(t, filepath.Join(base, "notes", "ok.md"), "ok\n", time.Time{})
		if err := os.Symlink(filepath.Join(outside, "secret.md"), filepath.Join(base, "notes", "leak.md")); err != nil {
			t.Fatal(err)
		}
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "outside") {
			t.Fatal(err)
		}
	})
	t.Run("folder cannot be listed", func(t *testing.T) {
		base := t.TempDir()
		hidden := filepath.Join(base, "notes", "hidden")
		writeFileAt(t, filepath.Join(base, "notes", "ok.md"), "ok\n", time.Time{})
		writeFileAt(t, filepath.Join(hidden, "a.md"), "a\n", time.Time{})
		if err := os.Chmod(hidden, 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(hidden, 0o755) })
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "could not be listed") {
			t.Fatal(err)
		}
	})
	t.Run("over cap", func(t *testing.T) {
		base := t.TempDir()
		for _, name := range []string{"a.md", "b.md", "c.md"} {
			writeFileAt(t, filepath.Join(base, "notes", name), name+"\n", time.Time{})
		}
		err := run(filesKind(base, 2, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "over the cap") {
			t.Fatal(err)
		}
	})
	t.Run("empty without allow", func(t *testing.T) {
		base := t.TempDir()
		if err := os.MkdirAll(filepath.Join(base, "notes"), 0o755); err != nil {
			t.Fatal(err)
		}
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), "has no files") {
			t.Fatal(err)
		}
	})
	t.Run("empty allow without marker", func(t *testing.T) {
		base := t.TempDir()
		if err := os.MkdirAll(filepath.Join(base, "notes"), 0o755); err != nil {
			t.Fatal(err)
		}
		settings := notesSettings()
		settings.AllowEmpty = true
		err := run(filesKind(base, 1000, nil), settings)
		if err == nil || !strings.Contains(err.Error(), ".foundry-source") {
			t.Fatal(err)
		}
	})
}

func TestLocalFilesEmptyMarker(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	marker := filepath.Join(notes, ".foundry-source")
	writeFileAt(t, marker, "real\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, "skip.pdf"), "pdf\n", time.Time{})
	before, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := notesSettings()
	settings.AllowEmpty = true
	rows := syncFiles(t, k, settings, docs)
	if len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
		t.Fatalf("rows %#v wants %d", rows, docs.wants)
	}
	after, err := os.ReadFile(marker)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("marker changed %q", after)
	}
}

func TestLocalFilesPathIdentityAndReadOnly(t *testing.T) {
	base := t.TempDir()
	rel := "north wing/team notes.md"
	other := "café.md"
	writeFileAt(t, filepath.Join(base, "notes", rel), "spaced\n", time.Time{})
	writeFileAt(t, filepath.Join(base, "notes", other), "accent\n", time.Time{})
	stamp := treeStamp(t, base)
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	rows := syncFiles(t, k, notesSettings(), docs)
	got := rowsByPath(rows)
	for _, path := range []string{rel, other} {
		id := got[path]["id"].(string)
		if id != localFileID("notes", "unknown", path) || !printableID(id) {
			t.Fatalf("%s id %q", path, id)
		}
	}
	if !bytes.Contains(docs.puts[0].doc.Text, []byte("Source: notes/")) {
		t.Fatalf("text %q", docs.puts[0].doc.Text)
	}
	if tree := treeStamp(t, base); tree != stamp {
		t.Fatalf("tree changed\nbefore %v\nafter %v", stamp, tree)
	}
}

func treeStamp(t *testing.T, root string) string {
	t.Helper()
	var lines []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(body)
		lines = append(lines, rel+" "+hex.EncodeToString(sum[:])+" "+info.ModTime().UTC().Format(time.RFC3339Nano))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(lines)
	return strings.Join(lines, "\n")
}

func TestLocalFilesReadLog(t *testing.T) {
	base := t.TempDir()
	name := "zephyr-quoll-9f3a.md"
	path := filepath.Join(base, "notes", name)
	writeFileAt(t, path, "hidden-body\n", time.Time{})
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o644) })
	var buf bytes.Buffer
	ctx := log.Into(context.Background(), slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	k := filesKind(base, 1000, nil)
	raw := localJSON(t, notesSettings())
	sink := &rowSink{}
	docs := &localDocs{}
	_, err := k.SyncPass(ctx, Source{Settings: raw}, []Table{{Name: "files"}}, map[string]RowWriter{"files": sink}, docs)
	if err == nil {
		t.Fatal("read succeeded")
	}
	text := buf.String()
	id := localFileID("notes", "unknown", name)
	if strings.Contains(text, name) || strings.Contains(text, "hidden-body") || strings.Contains(err.Error(), name) || strings.Contains(err.Error(), path) {
		t.Fatalf("log or error leaked\n%s\n%v", text, err)
	}
	if !strings.Contains(text, "notes") || !strings.Contains(text, id) || !strings.Contains(text, "permission denied") {
		t.Fatalf("log = %s", text)
	}
}

func TestLocalFilesPrepare(t *testing.T) {
	base := t.TempDir()
	if err := os.MkdirAll(filepath.Join(base, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Join(base, "calls"), 0o755)
	k := filesKind(base, 1000, nil)
	ok := func(raw string) {
		t.Helper()
		if _, err := k.Prepare(Source{Settings: json.RawMessage(raw)}); err != nil {
			t.Fatal(err)
		}
	}
	bad := func(raw, want string) {
		t.Helper()
		_, err := k.Prepare(Source{Settings: json.RawMessage(raw)})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want %q", err, want)
		}
	}
	bad(`{"feeds":[{"name":"Notes","buckets":1}]}`, "feed name")
	bad(`{"feeds":[{"name":"notes","buckets":1},{"name":"notes","buckets":1}]}`, "named twice")
	bad(`{"feeds":[{"name":"notes","buckets":1,"roles":[{"role":"Bad","match":"*"}]}]}`, "role name")
	bad(`{"feeds":[{"name":"notes","buckets":1,"roles":[{"role":"page","match":"*","stream":"NO"}]}]}`, "stream")
	bad(`{"feeds":[{"name":"notes","buckets":1,"roles":[{"role":"page","match":"["}]}]}`, "path.Match")
	bad(`{"feeds":[{"name":"notes","buckets":9}]}`, "buckets")
	bad(`{"feeds":[{"name":"notes","buckets":-1}]}`, "buckets")
	bad(`{"feeds":[{"name":"missing","buckets":1}]}`, "has no folder")
	bad(`{"feeds":[{"name":"notes","buckets":1}],"extra":true}`, "takes feeds")
	if _, err := k.Prepare(Source{Secret: "key", Settings: json.RawMessage(`{"feeds":[{"name":"notes","buckets":1}]}`)}); err == nil || !strings.Contains(err.Error(), "no key") {
		t.Fatal(err)
	}
	raw, err := k.Prepare(Source{Settings: json.RawMessage(`{"feeds":[{"name":"notes"}]}`)})
	if err != nil || !strings.Contains(string(raw), `"buckets":1`) {
		t.Fatalf("default buckets %s %v", raw, err)
	}
	ok(`{"feeds":[{"name":"notes","buckets":1}]}`)
	streams := k.Streams(Source{Settings: raw})
	if len(streams) != 1 || streams[0].Name != "notes_text" || streams[0].Table != "files" || streams[0].Format != Markdown {
		t.Fatalf("streams %+v", streams)
	}
	if _, err := k.Prepare(Source{Settings: json.RawMessage(`{"feeds":[{"name":"calls","buckets":8}]}`)}); err != nil {
		t.Fatal(err)
	}
}

// Test 20. A file that is not UTF-8 is left out. The valid files before and
// after it are imported, and its name is not logged. An only entry that is
// not UTF-8 fails the sync with the feed, the id and the reason.
func TestLocalFilesNotUTF8(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	badName := "midge-latin1.md"
	writeFileAt(t, filepath.Join(notes, "a-keep.md"), "alpha\n", time.Time{})
	if err := os.WriteFile(filepath.Join(notes, badName), []byte{0x48, 0x65, 0x6c, 0x6c, 0xf6}, 0o644); err != nil {
		t.Fatal(err)
	}
	writeFileAt(t, filepath.Join(notes, "z-keep.md"), "zeta\n", time.Time{})
	k := filesKind(base, 1000, nil)
	var buf bytes.Buffer
	ctx := log.Into(context.Background(), slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	docs := &localDocs{}
	sink := &rowSink{}
	_, err := k.SyncPass(ctx, Source{Settings: localJSON(t, notesSettings())}, []Table{{Name: "files"}}, map[string]RowWriter{"files": sink}, docs)
	if err != nil {
		t.Fatal(err)
	}
	got := rowsByPath(sink.rows)
	if len(sink.rows) != 2 || got["a-keep.md"] == nil || got["z-keep.md"] == nil || got[badName] != nil || docs.wants != 2 || len(docs.puts) != 2 {
		t.Fatalf("rows %#v wants %d puts %d", sink.rows, docs.wants, len(docs.puts))
	}
	if strings.Contains(buf.String(), badName) || !strings.Contains(buf.String(), "feed=notes") || !strings.Contains(buf.String(), "left_out=1") {
		t.Fatalf("log = %s", buf.String())
	}

	buf.Reset()
	only := LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1}}, Only: []LocalFilesOnly{{Feed: "notes", Path: badName}}}
	fresh := &localDocs{}
	sink = &rowSink{}
	_, err = k.SyncPass(ctx, Source{Settings: localJSON(t, only)}, []Table{{Name: "files"}}, map[string]RowWriter{"files": sink}, fresh)
	id := localFileID("notes", "unknown", badName)
	if err == nil || !strings.Contains(err.Error(), "notes") || !strings.Contains(err.Error(), id) || !strings.Contains(err.Error(), "not UTF-8") {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), badName) || strings.Contains(buf.String(), badName) || len(sink.rows) != 0 || fresh.wants != 0 || len(fresh.puts) != 0 {
		t.Fatalf("err %v log %s rows %d wants %d puts %d", err, buf.String(), len(sink.rows), fresh.wants, len(fresh.puts))
	}
}

// Test 21. An only entry that names a derived file while include_derived is
// false fails before any write, with or without an empty-feed marker.
func TestLocalFilesOnlyDerived(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "made.md"), "made\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, "plain.md"), "plain\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, ".foundry-source"), "marker\n", time.Time{})
	k := filesKind(base, 1000, nil)
	settings := LocalFilesSettings{
		Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1, Roles: []LocalFilesRole{{Role: "notes", Match: "made.md", Derived: true}}}},
		Only:  []LocalFilesOnly{{Feed: "notes", Path: "made.md"}},
	}
	for _, allow := range []bool{false, true} {
		settings.AllowEmpty = allow
		docs := &localDocs{}
		rows, err := syncFilesResult(k, settings, docs)
		if err == nil || len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
			t.Fatalf("allow %v err %v rows %d wants %d puts %d", allow, err, len(rows), docs.wants, len(docs.puts))
		}
	}
}

// Test 22. A link whose target is missing is left out. A link that resolves
// outside the feed still fails, and an only entry that names the missing
// target fails before any write.
func TestLocalFilesDanglingSymlink(t *testing.T) {
	t.Run("missing target", func(t *testing.T) {
		base := t.TempDir()
		notes := filepath.Join(base, "notes")
		writeFileAt(t, filepath.Join(notes, "ok.md"), "ok\n", time.Time{})
		if err := os.Symlink("missing-target.md", filepath.Join(notes, "gone.md")); err != nil {
			t.Fatal(err)
		}
		docs := &localDocs{}
		rows := syncFiles(t, filesKind(base, 1000, nil), notesSettings(), docs)
		if len(rows) != 1 || rows[0]["relative_path"] != "ok.md" || docs.wants != 1 || len(docs.puts) != 1 {
			t.Fatalf("rows %#v wants %d puts %d", rows, docs.wants, len(docs.puts))
		}
	})
	t.Run("only missing target", func(t *testing.T) {
		base := t.TempDir()
		notes := filepath.Join(base, "notes")
		writeFileAt(t, filepath.Join(notes, "ok.md"), "ok\n", time.Time{})
		writeFileAt(t, filepath.Join(notes, ".foundry-source"), "marker\n", time.Time{})
		if err := os.Symlink("missing-target.md", filepath.Join(notes, "gone.md")); err != nil {
			t.Fatal(err)
		}
		settings := notesSettings()
		settings.AllowEmpty = true
		settings.Only = []LocalFilesOnly{{Feed: "notes", Path: "gone.md"}}
		docs := &localDocs{}
		rows, err := syncFilesResult(filesKind(base, 1000, nil), settings, docs)
		if err == nil || len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
			t.Fatalf("err %v rows %d wants %d puts %d", err, len(rows), docs.wants, len(docs.puts))
		}
	})
	t.Run("resolves outside", func(t *testing.T) {
		base := t.TempDir()
		outside := t.TempDir()
		writeFileAt(t, filepath.Join(outside, "secret.md"), "nope\n", time.Time{})
		writeFileAt(t, filepath.Join(base, "notes", "ok.md"), "ok\n", time.Time{})
		if err := os.Symlink(filepath.Join(outside, "secret.md"), filepath.Join(base, "notes", "leak.md")); err != nil {
			t.Fatal(err)
		}
		docs := &localDocs{}
		rows, err := syncFilesResult(filesKind(base, 1000, nil), notesSettings(), docs)
		if err == nil || !strings.Contains(err.Error(), "outside") || len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
			t.Fatalf("err %v rows %d wants %d puts %d", err, len(rows), docs.wants, len(docs.puts))
		}
	})
}

// Test 23. Dot names are left out at any depth and not descended into. The
// marker at the feed root still lets an empty feed pass, and is not imported.
func TestLocalFilesDotNames(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "visible.md"), "visible\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, ".trash", "gone.md"), "trash\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, ".hidden.md"), "hidden\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, ".git", "objects", "pack.md"), "pack\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, ".foundry-source"), "marker\n", time.Time{})
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	rows := syncFiles(t, k, notesSettings(), docs)
	if len(rows) != 1 || rows[0]["relative_path"] != "visible.md" || len(docs.puts) != 1 {
		t.Fatalf("rows %#v puts %d", rows, len(docs.puts))
	}
	if err := os.Remove(filepath.Join(notes, "visible.md")); err != nil {
		t.Fatal(err)
	}
	settings := notesSettings()
	settings.AllowEmpty = true
	docs = &localDocs{}
	rows = syncFiles(t, k, settings, docs)
	if len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
		t.Fatalf("empty rows %#v wants %d", rows, docs.wants)
	}
}

// Test 24. A file longer than the text limit keeps at most that many bytes,
// cut back to a complete character. The row records the whole file.
func TestLocalFilesLargeFile(t *testing.T) {
	base := t.TempDir()
	if filesKind(base, 1000, nil).maxBytes() != 1<<20 {
		t.Fatalf("default max bytes %d", filesKind(base, 1000, nil).maxBytes())
	}
	const limit = 4
	body := append([]byte("ab"), 0xE2, 0x82, 0xAC)
	body = append(body, bytes.Repeat([]byte("x"), 40<<10)...)
	if utf8.RuneStart(body[limit]) {
		t.Fatal("fixture does not cut inside a character")
	}
	path := filepath.Join(base, "notes", "long.md")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o644); err != nil {
		t.Fatal(err)
	}
	k := filesKind(base, 1000, nil)
	k.opts.MaxBytes = limit
	docs := &localDocs{}
	rows := syncFiles(t, k, notesSettings(), docs)
	if len(rows) != 1 || len(docs.puts) != 1 {
		t.Fatalf("rows %d puts %d", len(rows), len(docs.puts))
	}
	sum := sha256.Sum256(body)
	if rows[0]["bytes"] != float64(len(body)) || rows[0]["content_sha256"] != hex.EncodeToString(sum[:]) {
		t.Fatalf("row %#v", rows[0])
	}
	kept := []byte("ab")
	want := localFileText("notes", "long.md", "unknown", fileInstant(t, path), kept)
	if !bytes.Equal(docs.puts[0].doc.Text, want) || int64(len(kept)) > limit || !utf8.Valid(docs.puts[0].doc.Text) {
		t.Fatalf("text %q", docs.puts[0].doc.Text)
	}
	edited := append([]byte(nil), body...)
	edited[len(edited)-1] = 'y'
	at := fileInstant(t, path)
	if err := os.WriteFile(path, edited, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	rows = syncFiles(t, k, notesSettings(), docs)
	newSum := sha256.Sum256(edited)
	if len(docs.puts) != 1 || rows[0]["content_sha256"] != hex.EncodeToString(newSum[:]) || rows[0]["bytes"] != float64(len(edited)) {
		t.Fatalf("puts %d row %#v", len(docs.puts), rows[0])
	}
	if !bytes.HasSuffix(docs.puts[0].doc.Text, kept) {
		t.Fatalf("edited text %q", docs.puts[0].doc.Text)
	}
}

// Test 25. bytes is an integer and derived is a boolean, the names other kinds use.
func TestLocalFilesColumnTypes(t *testing.T) {
	spec := localFilesTableSpec()
	got := map[string]string{}
	for _, col := range spec.Columns {
		got[col.Name] = col.Type
	}
	if got["bytes"] != "integer" || got["derived"] != "boolean" {
		t.Fatalf("types %#v", got)
	}
}

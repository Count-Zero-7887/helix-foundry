package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const madeUpPDF = "%PDF-1.4\nmade-up pdf body\n"

func pdfSettings(buckets int, roles ...LocalFilesRole) LocalFilesSettings {
	return LocalFilesSettings{Feeds: []LocalFilesFeed{{Name: "notes", Buckets: 1, PdfBuckets: buckets, Roles: roles}}}
}

func writePDF(t *testing.T, path, body string, at time.Time) {
	t.Helper()
	if body == "" {
		body = madeUpPDF
	}
	writeFileAt(t, path, body, at)
}

func leftCounts(t *testing.T, buf *bytes.Buffer) map[string]string {
	t.Helper()
	scans := logLines(buf, "local files scan")
	if len(scans) == 0 {
		t.Fatalf("no scan line\n%s", buf.String())
	}
	line := scans[0]
	out := map[string]string{}
	for _, reason := range localLeftOutReasons {
		if v := logAttr(line, "left_out_"+reason); v != "" {
			out[reason] = v
		}
	}
	return out
}

func dryAndSyncCounts(t *testing.T, k *localFilesKind, settings LocalFilesSettings) (dry, sync map[string]string) {
	t.Helper()
	raw := localJSON(t, settings)
	d, err := k.Discover(context.Background(), Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	dry = map[string]string{}
	if len(d.Warnings) > 0 {
		dry = parseDryReasons(d.Warnings[0])
	}
	ctx, buf := captureLocalLog(t)
	if _, err := syncFilesLogged(t, ctx, k, settings, &localDocs{}); err != nil {
		t.Fatal(err)
	}
	return dry, leftCounts(t, buf)
}

func parseDryReasons(line string) map[string]string {
	out := map[string]string{}
	start := strings.Index(line, "(")
	end := strings.LastIndex(line, ")")
	if start < 0 || end <= start {
		return out
	}
	for _, part := range strings.Split(line[start+1:end], ", ") {
		part = strings.TrimSpace(part)
		for _, reason := range localLeftOutReasons {
			if reason == "not_utf8" {
				continue
			}
			if strings.HasSuffix(part, " "+reason) {
				out[reason] = strings.TrimSpace(strings.TrimSuffix(part, reason))
				break
			}
		}
	}
	return out
}

// Test 1 (stand-in): one text + one PDF with pdf_buckets 1.
func TestLocalFilesPDFImportStandIn(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	at := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	writeFileAt(t, filepath.Join(notes, "page.md"), "page\n", at)
	writePDF(t, filepath.Join(notes, "guide.pdf"), madeUpPDF, at)
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := pdfSettings(1)
	rows := syncFiles(t, k, settings, docs)
	got := rowsByPath(rows)
	if len(got) != 2 || got["guide.pdf"] == nil || got["page.md"] == nil {
		t.Fatalf("rows %#v", got)
	}
	pdfID := localFileID("notes", "unknown", "guide.pdf")
	if got["guide.pdf"]["id"] != pdfID || got["guide.pdf"]["content_sha256"] != shaHex(madeUpPDF) {
		t.Fatalf("pdf row %#v", got["guide.pdf"])
	}
	var pdfPut *localPut
	for i := range docs.puts {
		if docs.puts[i].doc.ExternalID == pdfID {
			pdfPut = &docs.puts[i]
		}
	}
	if pdfPut == nil || pdfPut.stream != "notes_pdf" || string(pdfPut.doc.Text) != madeUpPDF || pdfPut.doc.URL != "" {
		t.Fatalf("pdf put %#v", pdfPut)
	}
	if bytes.Contains(pdfPut.doc.Text, []byte("Source:")) {
		t.Fatal("pdf carried a text header")
	}
	docs.reset()
	rows = syncFiles(t, k, settings, docs)
	if len(rows) != 2 || len(docs.puts) != 0 || docs.wants != 2 {
		t.Fatalf("second rows %d puts %d wants %d", len(rows), len(docs.puts), docs.wants)
	}
}

// Test 2: edit the PDF bytes.
func TestLocalFilesPDFEditStandIn(t *testing.T) {
	base := t.TempDir()
	path := filepath.Join(base, "notes", "guide.pdf")
	writePDF(t, path, madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := pdfSettings(1)
	syncFiles(t, k, settings, docs)
	id := localFileID("notes", "unknown", "guide.pdf")
	edited := madeUpPDF + "edited\n"
	writePDF(t, path, edited, time.Time{})
	docs.reset()
	syncFiles(t, k, settings, docs)
	if len(docs.puts) != 1 || docs.puts[0].doc.ExternalID != id || string(docs.puts[0].doc.Text) != edited {
		t.Fatalf("puts %#v", docs.puts)
	}
}

// Test 3: only modification time moves.
func TestLocalFilesPDFTimeOnlyStandIn(t *testing.T) {
	base := t.TempDir()
	path := filepath.Join(base, "notes", "guide.pdf")
	start := time.Date(2026, 5, 2, 8, 0, 0, 123456000, time.UTC)
	writePDF(t, path, madeUpPDF, start)
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := pdfSettings(1)
	rows := syncFiles(t, k, settings, docs)
	hash := rowsByPath(rows)["guide.pdf"]["content_sha256"]
	writePDF(t, path, madeUpPDF, start.Add(time.Second))
	docs.reset()
	rows = syncFiles(t, k, settings, docs)
	got := rowsByPath(rows)["guide.pdf"]
	if len(docs.puts) != 1 || got["content_sha256"] != hash {
		t.Fatalf("puts %d hash %v want %v", len(docs.puts), got["content_sha256"], hash)
	}
	moved := fileInstant(t, path)
	if got["modified_at"] != localInstant(moved) || !docs.puts[0].doc.At.Equal(moved) {
		t.Fatalf("time row %v put %v want %v", got["modified_at"], docs.puts[0].doc.At, moved)
	}
}

// Test 4: rename gives a new id.
func TestLocalFilesPDFRenameStandIn(t *testing.T) {
	base := t.TempDir()
	old := filepath.Join(base, "notes", "old.pdf")
	writePDF(t, old, madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	settings := pdfSettings(1)
	syncFiles(t, k, settings, docs)
	oldID := localFileID("notes", "unknown", "old.pdf")
	if err := os.Rename(old, filepath.Join(base, "notes", "new.pdf")); err != nil {
		t.Fatal(err)
	}
	docs.reset()
	rows := syncFiles(t, k, settings, docs)
	newID := localFileID("notes", "unknown", "new.pdf")
	got := rowsByPath(rows)
	if got["new.pdf"]["id"] != newID || got["old.pdf"] != nil || newID == oldID {
		t.Fatalf("rows %#v", got)
	}
}

// Test 5: pdf_buckets 0 counts pdf_off.
func TestLocalFilesPDFOff(t *testing.T) {
	base := t.TempDir()
	writeFileAt(t, filepath.Join(base, "notes", "page.md"), "page\n", time.Time{})
	writePDF(t, filepath.Join(base, "notes", "guide.pdf"), madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	ctx, buf := captureLocalLog(t)
	rows, err := syncFilesLogged(t, ctx, k, pdfSettings(0), &localDocs{})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rowsByPath(rows)["guide.pdf"] != nil {
		t.Fatalf("rows %#v", rows)
	}
	if leftCounts(t, buf)["pdf_off"] != "1" {
		t.Fatalf("%v", leftCounts(t, buf))
	}
}

// Test 6: pdf_buckets 2 splits across two streams stably.
func TestLocalFilesPDFBuckets(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writePDF(t, filepath.Join(notes, "a.pdf"), madeUpPDF+"a\n", time.Time{})
	writePDF(t, filepath.Join(notes, "b.pdf"), madeUpPDF+"b\n", time.Time{})
	writePDF(t, filepath.Join(notes, "c.pdf"), madeUpPDF+"c\n", time.Time{})
	k := filesKind(base, 1000, nil)
	settings := pdfSettings(2)
	streams, err := localStreams(settings, k.maxPDFBytes())
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, s := range streams {
		if strings.Contains(s.Name, "_pdf") {
			names = append(names, s.Name)
			if s.Format != PDF {
				t.Fatalf("format %v", s.Format)
			}
		}
	}
	if strings.Join(names, ",") != "notes_pdf_1,notes_pdf_2" {
		t.Fatalf("streams %v", names)
	}
	docs := &localDocs{}
	syncFiles(t, k, settings, docs)
	first := map[string]string{}
	for _, p := range docs.puts {
		first[p.doc.ExternalID] = p.stream
	}
	docs.reset()
	syncFiles(t, k, settings, docs)
	if len(docs.puts) != 0 {
		t.Fatalf("unexpected put on second sync: %d", len(docs.puts))
	}
	// Re-read wants to confirm targets; force by clearing held versions.
	docs.held = nil
	docs.reset()
	syncFiles(t, k, settings, docs)
	for _, p := range docs.puts {
		if first[p.doc.ExternalID] != p.stream {
			t.Fatalf("%s moved %s -> %s", p.doc.ExternalID, first[p.doc.ExternalID], p.stream)
		}
		if p.stream != "notes_pdf_1" && p.stream != "notes_pdf_2" {
			t.Fatalf("stream %s", p.stream)
		}
	}
}

// Test 7: over-size from listing is never opened; exact limit is imported;
// one byte over is left out.
func TestLocalFilesPDFOverSize(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	const limit = 40
	exact := make([]byte, limit)
	copy(exact, []byte("%PDF-1.4\n"))
	for i := len("%PDF-1.4\n"); i < len(exact); i++ {
		exact[i] = 'x'
	}
	over := append(append([]byte{}, exact...), 'y')
	if int64(len(exact)) != limit || int64(len(over)) != limit+1 {
		t.Fatalf("fixtures %d and %d", len(exact), len(over))
	}
	writeFileAt(t, filepath.Join(notes, "page.md"), "page\n", time.Time{})
	writeFileAt(t, filepath.Join(notes, "exact.pdf"), string(exact), time.Time{})
	writeFileAt(t, filepath.Join(notes, "over.pdf"), string(over), time.Time{})
	rec := &openRecorder{}
	k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: limit, Open: rec.open}}
	ctx, buf := captureLocalLog(t)
	rows, err := syncFilesLogged(t, ctx, k, pdfSettings(1), &localDocs{})
	if err != nil {
		t.Fatal(err)
	}
	got := rowsByPath(rows)
	if got["over.pdf"] != nil || got["exact.pdf"] == nil || got["exact.pdf"]["bytes"] != float64(limit) {
		t.Fatalf("rows %#v", got)
	}
	if leftCounts(t, buf)["pdf_over_size"] != "1" {
		t.Fatalf("%v", leftCounts(t, buf))
	}
	for _, p := range rec.paths {
		if filepath.Base(p) == "over.pdf" {
			t.Fatalf("opened oversize %v", rec.paths)
		}
	}
}

// Test 8: zero-byte PDF counts as empty; sync succeeds (stand-in).
func TestLocalFilesPDFEmpty(t *testing.T) {
	base := t.TempDir()
	writeFileAt(t, filepath.Join(base, "notes", "page.md"), "page\n", time.Time{})
	writeFileAt(t, filepath.Join(base, "notes", "empty.pdf"), "", time.Time{})
	k := filesKind(base, 1000, nil)
	ctx, buf := captureLocalLog(t)
	rows, err := syncFilesLogged(t, ctx, k, pdfSettings(1), &localDocs{})
	if err != nil {
		t.Fatal(err)
	}
	if rowsByPath(rows)["empty.pdf"] != nil || leftCounts(t, buf)["empty"] != "1" {
		t.Fatalf("rows %#v left %v", rows, leftCounts(t, buf))
	}
}

// Test 9: derived PDF is pdf_derived with include_derived true and false.
func TestLocalFilesPDFDerived(t *testing.T) {
	base := t.TempDir()
	writeFileAt(t, filepath.Join(base, "notes", "page.md"), "page\n", time.Time{})
	writePDF(t, filepath.Join(base, "notes", "tool.pdf"), madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	roles := []LocalFilesRole{{Role: "made", Match: "tool.pdf", Derived: true}}
	for _, include := range []bool{false, true} {
		settings := pdfSettings(1, roles...)
		settings.IncludeDerived = include
		ctx, buf := captureLocalLog(t)
		rows, err := syncFilesLogged(t, ctx, k, settings, &localDocs{})
		if err != nil {
			t.Fatal(err)
		}
		if rowsByPath(rows)["tool.pdf"] != nil || leftCounts(t, buf)["pdf_derived"] != "1" {
			t.Fatalf("include=%v rows %#v left %v", include, rows, leftCounts(t, buf))
		}
	}
}

// Test 10: rule stream applies to text only; PDF still goes to _pdf with the role.
func TestLocalFilesPDFIgnoresRuleStream(t *testing.T) {
	base := t.TempDir()
	writeFileAt(t, filepath.Join(base, "notes", "memo.md"), "memo\n", time.Time{})
	writePDF(t, filepath.Join(base, "notes", "memo.pdf"), madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	settings := pdfSettings(1, LocalFilesRole{Role: "brief", Match: "memo*", Stream: "briefs"})
	docs := &localDocs{}
	rows := syncFiles(t, k, settings, docs)
	got := rowsByPath(rows)
	if got["memo.md"]["role"] != "brief" || got["memo.pdf"]["role"] != "brief" {
		t.Fatalf("roles %#v", got)
	}
	streams := map[string]string{}
	for _, p := range docs.puts {
		streams[p.doc.ExternalID] = p.stream
	}
	if streams[got["memo.md"]["id"].(string)] != "notes_briefs" {
		t.Fatalf("text stream %v", streams)
	}
	if streams[got["memo.pdf"]["id"].(string)] != "notes_pdf" {
		t.Fatalf("pdf stream %v", streams)
	}
}

// Test 11: non-UTF-8 PDF bytes are fine.
func TestLocalFilesPDFNonUTF8(t *testing.T) {
	base := t.TempDir()
	body := "%PDF-1.4\n\xff\xfe binary\n"
	writeFileAt(t, filepath.Join(base, "notes", "bin.pdf"), body, time.Time{})
	k := filesKind(base, 1000, nil)
	docs := &localDocs{}
	rows := syncFiles(t, k, pdfSettings(1), docs)
	if len(rows) != 1 || string(docs.puts[0].doc.Text) != body {
		t.Fatalf("rows %#v puts %#v", rows, docs.puts)
	}
}

// Test 12: PDF stream over the cap fails preflight alone.
func TestLocalFilesPDFCap(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "a.md"), "a\n", time.Time{})
	writePDF(t, filepath.Join(notes, "1.pdf"), madeUpPDF+"1\n", time.Time{})
	writePDF(t, filepath.Join(notes, "2.pdf"), madeUpPDF+"2\n", time.Time{})
	k := filesKind(base, 1, nil)
	docs := &localDocs{}
	rows, err := syncFilesResult(k, pdfSettings(1), docs)
	if err == nil || !strings.Contains(err.Error(), "notes_pdf") || len(rows) != 0 || docs.wants != 0 || len(docs.puts) != 0 {
		t.Fatalf("err %v rows %d wants %d puts %d", err, len(rows), docs.wants, len(docs.puts))
	}
}

// Test 13: only list with a PDF.
func TestLocalFilesPDFOnly(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "page.md"), "page\n", time.Time{})
	writePDF(t, filepath.Join(notes, "guide.pdf"), madeUpPDF, time.Time{})
	writePDF(t, filepath.Join(notes, "big.pdf"), madeUpPDF+strings.Repeat("z", 100), time.Time{})
	k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: 40}}
	settings := pdfSettings(1)
	settings.Only = []LocalFilesOnly{{Feed: "notes", Path: "guide.pdf"}}
	rows := syncFiles(t, k, settings, &localDocs{})
	if len(rows) != 1 || rowsByPath(rows)["guide.pdf"] == nil {
		t.Fatalf("rows %#v", rows)
	}
	off := pdfSettings(0)
	off.Only = []LocalFilesOnly{{Feed: "notes", Path: "guide.pdf"}}
	if _, err := syncFilesResult(k, off, &localDocs{}); err == nil || !strings.Contains(err.Error(), "not eligible") {
		t.Fatalf("pdf_off only err %v", err)
	}
	over := pdfSettings(1)
	over.Only = []LocalFilesOnly{{Feed: "notes", Path: "big.pdf"}}
	if _, err := syncFilesResult(k, over, &localDocs{}); err == nil || !strings.Contains(err.Error(), "not eligible") {
		t.Fatalf("oversize only err %v", err)
	}
}

// Test 14: a feed whose only eligible file is a PDF is not empty.
func TestLocalFilesPDFNotEmptyFeed(t *testing.T) {
	base := t.TempDir()
	writePDF(t, filepath.Join(base, "notes", "guide.pdf"), madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	if _, err := syncFilesResult(k, pdfSettings(1), &localDocs{}); err != nil {
		t.Fatal(err)
	}
}

// Test 15: settings validation for pdf_buckets and stream clashes.
func TestLocalFilesPDFSettings(t *testing.T) {
	base := t.TempDir()
	for _, feed := range []string{"notes", "a", "a_b"} {
		if err := os.MkdirAll(filepath.Join(base, feed), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	k := filesKind(base, 1000, nil)
	for _, n := range []int{-1, 9} {
		raw := localJSON(t, pdfSettings(n))
		if _, err := k.Prepare(Source{Settings: raw}); err == nil {
			t.Fatalf("accepted pdf_buckets %d", n)
		}
	}
	okStream := LocalFilesSettings{Feeds: []LocalFilesFeed{{
		Name: "notes", Buckets: 1, PdfBuckets: 0,
		Roles: []LocalFilesRole{{Role: "x", Match: "a.md", Stream: "pdf_1"}},
	}}}
	if _, err := k.Prepare(Source{Settings: localJSON(t, okStream)}); err != nil {
		t.Fatalf("pdf_1 with pdf_buckets 0: %v", err)
	}
	okStream.Feeds[0].PdfBuckets = 1
	if _, err := k.Prepare(Source{Settings: localJSON(t, okStream)}); err != nil {
		t.Fatalf("pdf_1 with pdf_buckets 1: %v", err)
	}
	okStream.Feeds[0].PdfBuckets = 2
	if _, err := k.Prepare(Source{Settings: localJSON(t, okStream)}); err == nil || !strings.Contains(err.Error(), "notes_pdf_1") {
		t.Fatalf("clash err %v", err)
	}
	// feed "a" + stream "b_pdf" → a_b_pdf; feed "a_b" pdf_buckets 1 → a_b_pdf.
	clash := LocalFilesSettings{Feeds: []LocalFilesFeed{
		{Name: "a", Buckets: 1, Roles: []LocalFilesRole{{Role: "x", Match: "a.md", Stream: "b_pdf"}}},
		{Name: "a_b", Buckets: 1, PdfBuckets: 1},
	}}
	if _, err := k.Prepare(Source{Settings: localJSON(t, clash)}); err == nil || !strings.Contains(err.Error(), "a_b_pdf") {
		t.Fatalf("cross-feed clash err %v", err)
	}
}

// Test 17: dry run counts the three PDF reasons without opening files.
func TestLocalFilesPDFDryRunReasons(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	writeFileAt(t, filepath.Join(notes, "page.md"), "page\n", time.Time{})
	writePDF(t, filepath.Join(notes, "off.pdf"), madeUpPDF, time.Time{})
	writePDF(t, filepath.Join(notes, "made.pdf"), madeUpPDF, time.Time{})
	writePDF(t, filepath.Join(notes, "big.pdf"), madeUpPDF+strings.Repeat("q", 80), time.Time{})
	rec := &openRecorder{errFor: map[string]error{
		"off.pdf": errorsNew("should not open"), "made.pdf": errorsNew("should not open"), "big.pdf": errorsNew("should not open"),
	}}
	k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: 40, Open: rec.open}}
	raw := localJSON(t, LocalFilesSettings{Feeds: []LocalFilesFeed{{
		Name: "notes", Buckets: 1, PdfBuckets: 0,
		Roles: []LocalFilesRole{{Role: "made", Match: "made.pdf", Derived: true}},
	}}})
	d, err := k.Discover(context.Background(), Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	wantOff := "feed notes: 1 candidate files, 3 left out (3 pdf_off)"
	if len(d.Warnings) != 1 || d.Warnings[0] != wantOff {
		t.Fatalf("warnings %#v want %q", d.Warnings, wantOff)
	}
	for _, p := range rec.paths {
		baseName := filepath.Base(p)
		if baseName != localFilesMarker && strings.HasSuffix(baseName, ".pdf") {
			t.Fatalf("opened %v", rec.paths)
		}
	}
	rec.paths = nil
	raw = localJSON(t, LocalFilesSettings{Feeds: []LocalFilesFeed{{
		Name: "notes", Buckets: 1, PdfBuckets: 1,
		Roles: []LocalFilesRole{{Role: "made", Match: "made.pdf", Derived: true}},
	}}})
	d, err = k.Discover(context.Background(), Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	wantOn := "feed notes: 2 candidate files, 2 left out (1 pdf_derived, 1 pdf_over_size)"
	if len(d.Warnings) != 1 || d.Warnings[0] != wantOn {
		t.Fatalf("warnings %#v want %q", d.Warnings, wantOn)
	}
	for _, p := range rec.paths {
		if strings.HasSuffix(filepath.Base(p), ".pdf") {
			t.Fatalf("opened pdf %v", rec.paths)
		}
	}
}

func errorsNew(s string) error { return errString(s) }

type errString string

func (e errString) Error() string { return string(e) }

// Test 18: privacy — distinctive PDF names never appear in logs or dry-run warnings.
func TestLocalFilesPDFPrivacy(t *testing.T) {
	base := t.TempDir()
	notes := filepath.Join(base, "notes")
	archive := filepath.Join(base, "archive")
	writeFileAt(t, filepath.Join(notes, "keep.md"), "keep\n", time.Time{})
	writeFileAt(t, filepath.Join(archive, "keep.md"), "keep\n", time.Time{})
	names := []string{"zephyr-off.pdf", "quoll-derived.pdf", "manta-over.pdf", "ibis-empty.pdf"}
	writePDF(t, filepath.Join(archive, names[0]), madeUpPDF, time.Time{})
	writePDF(t, filepath.Join(notes, names[1]), madeUpPDF, time.Time{})
	writePDF(t, filepath.Join(notes, names[2]), madeUpPDF+strings.Repeat("x", 80), time.Time{})
	writeFileAt(t, filepath.Join(notes, names[3]), "", time.Time{})
	k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: 40}}
	settings := LocalFilesSettings{Feeds: []LocalFilesFeed{
		{
			Name: "notes", Buckets: 1, PdfBuckets: 1,
			Roles: []LocalFilesRole{{Role: "made", Match: "quoll-derived.pdf", Derived: true}},
		},
		{Name: "archive", Buckets: 1, PdfBuckets: 0},
	}}
	raw := localJSON(t, settings)
	d, err := k.Discover(context.Background(), Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	ctx, buf := captureLocalLog(t)
	if _, err := syncFilesLogged(t, ctx, k, settings, &localDocs{}); err != nil {
		t.Fatal(err)
	}
	logText := buf.String()
	for _, name := range names {
		for _, w := range d.Warnings {
			if strings.Contains(w, name) {
				t.Fatalf("warning held %s: %s", name, w)
			}
		}
		if strings.Contains(logText, name) {
			t.Fatalf("log held %s\n%s", name, logText)
		}
	}
	joined := strings.Join(d.Warnings, "\n")
	if !strings.Contains(joined, "pdf_off") {
		t.Fatalf("pdf_off missing from warnings %#v", d.Warnings)
	}
}

// Test 19: connector from before this change — no pdf_buckets field.
func TestLocalFilesPDFLegacySettings(t *testing.T) {
	base := t.TempDir()
	writeFileAt(t, filepath.Join(base, "notes", "page.md"), "page\n", time.Time{})
	writePDF(t, filepath.Join(base, "notes", "guide.pdf"), madeUpPDF, time.Time{})
	k := filesKind(base, 1000, nil)
	raw := json.RawMessage(`{"feeds":[{"name":"notes","buckets":1,"roles":[{"role":"x","match":"page.md","stream":"pdf_1"}]}],"include_derived":false,"allow_empty":false}`)
	prepared, err := k.Prepare(Source{Settings: raw})
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(prepared, []byte("pdf_buckets")) {
		t.Fatalf("prepared added pdf_buckets: %s", prepared)
	}
	streams := k.Streams(Source{Settings: prepared})
	names := []string{}
	for _, s := range streams {
		names = append(names, s.Name)
	}
	if strings.Join(names, ",") != "notes_pdf_1,notes_text" {
		t.Fatalf("streams %v", names)
	}
	docs := &localDocs{}
	sink := &rowSink{}
	_, err = k.SyncPass(context.Background(), Source{Settings: prepared}, []Table{{Name: "files"}}, map[string]RowWriter{"files": sink}, docs)
	if err != nil {
		t.Fatal(err)
	}
	if len(sink.rows) != 1 || rowsByPath(sink.rows)["guide.pdf"] != nil {
		t.Fatalf("rows %#v", sink.rows)
	}
}

// Test 22: memory bound — a handle that yields far past the limit is only
// read up to limit+1 bytes.
func TestLocalFilesPDFBoundedRead(t *testing.T) {
	base := t.TempDir()
	path := filepath.Join(base, "notes", "grow.pdf")
	writePDF(t, path, madeUpPDF, time.Time{})
	const limit int64 = 30
	var readTotal int
	huge := []byte(madeUpPDF + strings.Repeat("G", int(limit*20)))
	k := &localFilesKind{opts: LocalFilesOptions{
		SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: limit,
		Open: func(p string) (LocalFile, error) {
			if filepath.Base(p) != "grow.pdf" {
				return os.Open(p)
			}
			info, err := os.Stat(p)
			if err != nil {
				return nil, err
			}
			// Stat reports the listing size (under the limit); Read serves a
			// much larger body, as if the file grew after the listing.
			return &fatPDF{
				info: info, data: huge, n: &readTotal, listedSize: int64(len(madeUpPDF)),
			}, nil
		},
	}}
	settings := pdfSettings(1)
	settings.AllowEmpty = true
	writeFileAt(t, filepath.Join(base, "notes", ".foundry-source"), "m\n", time.Time{})
	_, err := syncFilesResult(k, settings, &localDocs{})
	_ = err
	if readTotal == 0 {
		t.Fatal("expected the growing PDF to be read")
	}
	if int64(readTotal) > limit+1 {
		t.Fatalf("read %d over limit+1=%d", readTotal, limit+1)
	}
}

type fatPDF struct {
	info       os.FileInfo
	data       []byte
	off        int
	n          *int
	listedSize int64
}

func (f *fatPDF) Stat() (os.FileInfo, error) {
	return listedSizeInfo{FileInfo: f.info, size: f.listedSize}, nil
}
func (f *fatPDF) Close() error { return nil }
func (f *fatPDF) Read(p []byte) (int, error) {
	if f.off >= len(f.data) {
		return 0, io.EOF
	}
	n := copy(p, f.data[f.off:])
	f.off += n
	*f.n += n
	return n, nil
}

type listedSizeInfo struct {
	os.FileInfo
	size int64
}

func (l listedSizeInfo) Size() int64 { return l.size }

// Tests 23–25: reason priority cases.
func TestLocalFilesPDFReasonPriority(t *testing.T) {
	t.Run("pdf_off wins over size and empty", func(t *testing.T) {
		base := t.TempDir()
		notes := filepath.Join(base, "notes")
		writeFileAt(t, filepath.Join(notes, "page.md"), "page\n", time.Time{})
		writePDF(t, filepath.Join(notes, "big.pdf"), madeUpPDF+strings.Repeat("x", 80), time.Time{})
		writeFileAt(t, filepath.Join(notes, "zero.pdf"), "", time.Time{})
		k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: 40}}
		settings := pdfSettings(0)
		dry, sync := dryAndSyncCounts(t, k, settings)
		if sync["pdf_off"] != "2" || dry["pdf_off"] != "2" {
			t.Fatalf("dry %#v sync %#v", dry, sync)
		}
		if sync["pdf_over_size"] != "" || sync["empty"] != "" {
			t.Fatalf("wrong reasons %#v", sync)
		}
	})
	t.Run("derived before size; empty and over_size when on", func(t *testing.T) {
		base := t.TempDir()
		notes := filepath.Join(base, "notes")
		writePDF(t, filepath.Join(notes, "ok.pdf"), madeUpPDF, time.Time{})
		writePDF(t, filepath.Join(notes, "made.pdf"), madeUpPDF+strings.Repeat("x", 80), time.Time{})
		writeFileAt(t, filepath.Join(notes, "zero.pdf"), "", time.Time{})
		writePDF(t, filepath.Join(notes, "big.pdf"), madeUpPDF+strings.Repeat("y", 80), time.Time{})
		k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: 40}}
		for _, include := range []bool{false, true} {
			settings := pdfSettings(1, LocalFilesRole{Role: "made", Match: "made.pdf", Derived: true})
			settings.IncludeDerived = include
			dry, sync := dryAndSyncCounts(t, k, settings)
			if sync["pdf_derived"] != "1" || sync["empty"] != "1" || sync["pdf_over_size"] != "1" {
				t.Fatalf("include=%v sync %#v", include, sync)
			}
			if dry["pdf_derived"] != sync["pdf_derived"] || dry["empty"] != sync["empty"] || dry["pdf_over_size"] != sync["pdf_over_size"] {
				t.Fatalf("dry %#v sync %#v", dry, sync)
			}
		}
	})
	t.Run("only list not_selected; zero on list fails preflight", func(t *testing.T) {
		base := t.TempDir()
		notes := filepath.Join(base, "notes")
		writePDF(t, filepath.Join(notes, "ok.pdf"), madeUpPDF, time.Time{})
		writePDF(t, filepath.Join(notes, "big.pdf"), madeUpPDF+strings.Repeat("x", 80), time.Time{})
		writeFileAt(t, filepath.Join(notes, "zero.pdf"), "", time.Time{})
		k := &localFilesKind{opts: LocalFilesOptions{SourcesBase: base, MaxPerStream: 1000, MaxPDFBytes: 40}}
		settings := pdfSettings(1)
		settings.Only = []LocalFilesOnly{{Feed: "notes", Path: "ok.pdf"}}
		dry, sync := dryAndSyncCounts(t, k, settings)
		if sync["not_selected"] != "2" || dry["not_selected"] != "2" {
			t.Fatalf("dry %#v sync %#v", dry, sync)
		}
		settings.Only = []LocalFilesOnly{{Feed: "notes", Path: "zero.pdf"}}
		raw := localJSON(t, settings)
		d, err := k.Discover(context.Background(), Source{Settings: raw})
		if err != nil {
			t.Fatal(err)
		}
		if len(d.Warnings) == 0 || !strings.Contains(d.Warnings[len(d.Warnings)-1], "a sync would stop") {
			t.Fatalf("warnings %#v", d.Warnings)
		}
		ctx, buf := captureLocalLog(t)
		rows, err := syncFilesLogged(t, ctx, k, settings, &localDocs{})
		if err == nil || len(rows) != 0 {
			t.Fatalf("err %v rows %d", err, len(rows))
		}
		passes := logLines(buf, "local files pass")
		if len(passes) != 1 || logAttr(passes[0], "complete") != "false" || logAttr(passes[0], "stage") != "preflight" {
			t.Fatalf("passes %v", passes)
		}
		if len(logLines(buf, "local files scan")) != 0 {
			t.Fatalf("unexpected scan on failed preflight\n%s", buf.String())
		}
	})
}

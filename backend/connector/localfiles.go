package connector

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/helixdb/helix-foundry/backend/pkg/log"
)

var _ PassKind = (*localFilesKind)(nil)

const (
	// localSourcesDefault is the sources folder when a catalog is built
	// without WithLocalFiles. Deployments set their own.
	localSourcesDefault = "/sources"
	// localFilesCapDefault is config.MaxDocumentsPerStream. A stream with
	// more eligible files than the deployment's cap fails before it writes.
	localFilesCapDefault = 1000
	// localFilesMaxBytesDefault is foundry.documents.max_bytes when a
	// catalog is built without one. Stored text keeps at most this many
	// bytes of a file; the row's size and digest still cover the whole file.
	localFilesMaxBytesDefault int64 = 1 << 20
	// localFilesMaxPDFBytesDefault is foundry.documents.max_pdf_bytes when a
	// catalog is built without one. A PDF over this size is left out.
	localFilesMaxPDFBytesDefault int64 = 3 << 20
	localFilesTable                    = "files"
	// localFilesMarker proves an empty feed folder is the source and not an
	// unmounted folder. It is opened and never imported.
	localFilesMarker       = ".foundry-source"
	localFilesReadAttempts = 4
)

// Left-out reasons, in the order they are applied and logged.
var localLeftOutReasons = []string{
	"dot_name", "no_target", "excluded_subfolder", "not_regular",
	"pdf_off", "other_type", "pdf_derived", "derived_off", "not_selected",
	"empty", "pdf_over_size", "not_utf8",
}

type localLeftOut struct {
	DotName, NoTarget, ExcludedSubfolder, NotRegular, PdfOff, OtherType int
	PdfDerived, DerivedOff, NotSelected, Empty, PdfOverSize, NotUTF8    int
}

func (l localLeftOut) total() int {
	return l.DotName + l.NoTarget + l.ExcludedSubfolder + l.NotRegular +
		l.PdfOff + l.OtherType + l.PdfDerived + l.DerivedOff + l.NotSelected +
		l.Empty + l.PdfOverSize + l.NotUTF8
}

func (l localLeftOut) count(reason string) int {
	switch reason {
	case "dot_name":
		return l.DotName
	case "no_target":
		return l.NoTarget
	case "excluded_subfolder":
		return l.ExcludedSubfolder
	case "not_regular":
		return l.NotRegular
	case "pdf_off":
		return l.PdfOff
	case "other_type":
		return l.OtherType
	case "pdf_derived":
		return l.PdfDerived
	case "derived_off":
		return l.DerivedOff
	case "not_selected":
		return l.NotSelected
	case "empty":
		return l.Empty
	case "pdf_over_size":
		return l.PdfOverSize
	case "not_utf8":
		return l.NotUTF8
	default:
		return 0
	}
}

type localFeedReport struct {
	name       string
	marker     bool
	candidates int
	left       localLeftOut
	rows       int
	offered    int
	truncated  int
}

type localFeedError struct {
	feed string
	err  error
}

func (e *localFeedError) Error() string { return e.err.Error() }
func (e *localFeedError) Unwrap() error { return e.err }

func localFeedErr(feed string, err error) error {
	return &localFeedError{feed: feed, err: err}
}

func (k *localFilesKind) open(path string) (LocalFile, error) {
	if k.opts.Open != nil {
		return k.opts.Open(path)
	}
	return os.Open(path)
}

func localAttemptID() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

// A local install has one owner and no sign-in, and its plan turns every
// connector kind on for every workspace. local_files therefore adds no
// per-workspace permission: any workspace can read any feed the deployment
// mounts. It is meant for an install dedicated to the people allowed to
// see those folders.
//
// The deployment chooses the sources folder and, per feed, subfolders that
// another feed owns. A connector only names feeds. Paths are checked again
// every time settings arrive and on every sync, after resolving symlinks.
type localFilesKind struct{ opts LocalFilesOptions }

func (k *localFilesKind) Name() string        { return "local_files" }
func (k *localFilesKind) DisplayName() string { return "Local files" }
func (k *localFilesKind) Hint(string) string  { return "" }

func (k *localFilesKind) sourcesBase() string {
	if k.opts.SourcesBase == "" {
		return localSourcesDefault
	}
	return k.opts.SourcesBase
}

func (k *localFilesKind) cap() int {
	if k.opts.MaxPerStream < 1 {
		return localFilesCapDefault
	}
	return k.opts.MaxPerStream
}

func (k *localFilesKind) maxBytes() int64 {
	if k.opts.MaxBytes < 1 {
		return localFilesMaxBytesDefault
	}
	return k.opts.MaxBytes
}

func (k *localFilesKind) maxPDFBytes() int64 {
	if k.opts.MaxPDFBytes < 1 {
		return localFilesMaxPDFBytesDefault
	}
	return k.opts.MaxPDFBytes
}

// LocalFilesSettings are a local_files connector's settings. There is no
// credential. After creation only AllowEmpty may change.
type LocalFilesSettings struct {
	Feeds          []LocalFilesFeed `json:"feeds"`
	IncludeDerived bool             `json:"include_derived"`
	AllowEmpty     bool             `json:"allow_empty"`
	Only           []LocalFilesOnly `json:"only,omitempty"`
}

// LocalFilesFeed is one folder under the deployment's sources base.
type LocalFilesFeed struct {
	Name    string `json:"name"`
	Buckets int    `json:"buckets"`
	// PdfBuckets is 0 to 8. 0 leaves PDFs out (the default). 1 puts them in
	// one <feed>_pdf stream; 2 to 8 split them across <feed>_pdf_1 .. _n.
	PdfBuckets int              `json:"pdf_buckets,omitempty"`
	Roles      []LocalFilesRole `json:"roles,omitempty"`
}

// LocalFilesRole is the first matching rule for a file's name.
type LocalFilesRole struct {
	Role    string `json:"role"`
	Match   string `json:"match"`
	Stream  string `json:"stream,omitempty"`
	Derived bool   `json:"derived,omitempty"`
}

// LocalFilesOnly limits a sync to one file. When Only is non-empty, the
// feeds it names are exactly the connector's feeds.
type LocalFilesOnly struct {
	Feed string `json:"feed"`
	Path string `json:"path"`
}

var (
	localNamePattern    = regexp.MustCompile(`^[a-z][a-z0-9_]{0,19}$`)
	localStreamPattern  = regexp.MustCompile(`^[a-z][a-z0-9_]{0,10}$`)
	errLocalChanged     = errors.New("changed while it was read")
	errLocalOutside     = errors.New("outside the feed folder")
	errLocalUTF8        = errors.New("not UTF-8")
	errLocalEmpty       = errors.New("empty")
	errLocalPDFOverSize = errors.New("over the PDF size limit")
)

// LocalFilesEdit reports whether next may replace a stored local_files
// config. Only allow_empty may differ. Both values are prepared settings.
func LocalFilesEdit(current, next json.RawMessage) error {
	var was, now LocalFilesSettings
	if json.Unmarshal(current, &was) != nil || json.Unmarshal(next, &now) != nil {
		return invalid("local files settings cannot be read")
	}
	was.AllowEmpty, now.AllowEmpty = false, false
	if !jsonEqual(was, now) {
		return invalid("only allow_empty can change after a local files connector is created; create a new connector to change feeds, roles, streams, buckets, only or include_derived")
	}
	return nil
}

func jsonEqual(a, b any) bool {
	ab, errA := json.Marshal(a)
	bb, errB := json.Marshal(b)
	return errA == nil && errB == nil && bytes.Equal(ab, bb)
}

func (k *localFilesKind) Prepare(src Source) (json.RawMessage, error) {
	settings, _, err := k.settings(src)
	if err != nil {
		return nil, err
	}
	if err := k.walk(settings, false); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(settings)
	if err != nil {
		return nil, invalid("local files settings cannot be stored")
	}
	return raw, nil
}

func (k *localFilesKind) Streams(src Source) []Stream {
	_, streams, err := k.settings(Source{Settings: src.Settings})
	if err != nil {
		return nil
	}
	return streams
}

func (k *localFilesKind) Discover(ctx context.Context, src Source) (Discovery, error) {
	settings, _, err := k.settings(src)
	if err != nil {
		return Discovery{}, err
	}
	if src.ForSync {
		if err := k.roots(settings); err != nil {
			return Discovery{}, err
		}
		return Discovery{Tables: []Table{localFilesTableSpec()}}, nil
	}
	_, reports, stops, err := k.collect(settings, collectDry)
	if err != nil {
		return Discovery{}, err
	}
	warnings := make([]string, 0, len(reports)+len(stops))
	for _, feed := range reports {
		warnings = append(warnings, localDryFeedLine(feed))
	}
	for _, stop := range stops {
		warnings = append(warnings, stop)
	}
	return Discovery{Tables: []Table{localFilesTableSpec()}, Warnings: warnings}, nil
}

func (k *localFilesKind) Sync(ctx context.Context, src Source, table Table, w RowWriter) (Table, error) {
	return k.SyncDocuments(ctx, src, table, w, noDocuments{})
}

func (k *localFilesKind) SyncDocuments(ctx context.Context, src Source, table Table, rows RowWriter, docs DocumentWriter) (Table, error) {
	_, err := k.SyncPass(ctx, src, []Table{table}, map[string]RowWriter{table.Name: rows}, docs)
	return localFilesTableSpec(), err
}

func (k *localFilesKind) SyncPass(ctx context.Context, src Source, tables []Table, rows map[string]RowWriter, docs DocumentWriter) ([]Table, error) {
	for _, table := range tables {
		if table.Name != localFilesTable {
			return tables, invalid("local files has no object %q", table.Name)
		}
	}
	w := rows[localFilesTable]
	if w == nil {
		return tables, invalid("local files has no object %q", localFilesTable)
	}
	settings, streams, err := k.settings(src)
	if err != nil {
		return tables, err
	}
	attempt := localAttemptID()
	files, reports, _, err := k.collect(settings, collectSync)
	if err != nil {
		feed := ""
		var fe *localFeedError
		if errors.As(err, &fe) {
			feed = fe.feed
		}
		k.logPass(ctx, attempt, src.ConnectorID, false, "preflight", feed, 0, 0)
		return tables, err
	}
	byFeed := map[string]*localFeedReport{}
	for i := range reports {
		byFeed[reports[i].name] = &reports[i]
	}
	streamOffered := map[string]int{}
	for _, stream := range streams {
		streamOffered[stream.Name] = 0
	}
	var totalRows, totalOffered int
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			k.logPass(ctx, attempt, src.ConnectorID, false, "read", file.feed, totalRows, totalOffered)
			return tables, err
		}
		result, err := k.publishFile(ctx, file, w, docs)
		if err != nil {
			k.logPass(ctx, attempt, src.ConnectorID, false, "read", file.feed, totalRows, totalOffered)
			return tables, err
		}
		rep := byFeed[file.feed]
		if result.leftOut {
			switch result.leftReason {
			case "empty":
				rep.left.Empty++
			case "pdf_over_size":
				rep.left.PdfOverSize++
			default:
				rep.left.NotUTF8++
			}
			continue
		}
		rep.rows++
		totalRows++
		if result.offered {
			rep.offered++
			totalOffered++
			streamOffered[file.target]++
		}
		if result.truncated {
			rep.truncated++
		}
	}
	for i := range reports {
		rep := &reports[i]
		if rep.candidates > 0 && rep.rows == 0 {
			if !settings.AllowEmpty {
				k.logPass(ctx, attempt, src.ConnectorID, false, "read", rep.name, totalRows, totalOffered)
				return tables, localFeedErr(rep.name, refused(nil, "feed %s has no files", rep.name))
			}
			if !rep.marker {
				k.logPass(ctx, attempt, src.ConnectorID, false, "read", rep.name, totalRows, totalOffered)
				return tables, localFeedErr(rep.name, refused(nil, "feed %s has no files and no .foundry-source marker", rep.name))
			}
		}
	}
	for _, rep := range reports {
		k.logScan(ctx, attempt, src.ConnectorID, rep)
	}
	streamNames := make([]string, 0, len(streamOffered))
	for name := range streamOffered {
		streamNames = append(streamNames, name)
	}
	slices.Sort(streamNames)
	for _, name := range streamNames {
		log.From(ctx).Info("local files stream",
			"attempt", attempt, "connector", src.ConnectorID,
			"stream", name, "offered", streamOffered[name], "cap", k.cap())
	}
	k.logPass(ctx, attempt, src.ConnectorID, true, "done", "", totalRows, totalOffered)
	return []Table{localFilesTableSpec()}, nil
}

func (k *localFilesKind) logScan(ctx context.Context, attempt, connectorID string, rep localFeedReport) {
	args := []any{
		"attempt", attempt, "connector", connectorID, "feed", rep.name,
		"candidates", rep.candidates, "rows", rep.rows, "offered", rep.offered,
		"left_out", rep.left.total(), "truncated", rep.truncated,
	}
	for _, reason := range localLeftOutReasons {
		if n := rep.left.count(reason); n > 0 {
			args = append(args, "left_out_"+reason, n)
		}
	}
	log.From(ctx).Info("local files scan", args...)
}

func (k *localFilesKind) logPass(ctx context.Context, attempt, connectorID string, complete bool, stage, feed string, rows, offered int) {
	args := []any{
		"attempt", attempt, "connector", connectorID,
		"complete", complete, "stage", stage,
		"rows", rows, "offered", offered,
	}
	if feed != "" {
		args = append(args, "feed", feed)
	}
	logger := log.From(ctx)
	if complete {
		logger.Info("local files pass", args...)
		return
	}
	logger.Warn("local files pass", args...)
}

func localDryFeedLine(rep localFeedReport) string {
	var b strings.Builder
	fmt.Fprintf(&b, "feed %s: %d candidate files, %d left out", rep.name, rep.candidates, rep.left.total())
	if rep.left.total() == 0 {
		return b.String()
	}
	b.WriteString(" (")
	first := true
	for _, reason := range localLeftOutReasons {
		if reason == "not_utf8" {
			continue
		}
		n := rep.left.count(reason)
		if n == 0 {
			continue
		}
		if !first {
			b.WriteString(", ")
		}
		first = false
		fmt.Fprintf(&b, "%d %s", n, reason)
	}
	b.WriteByte(')')
	return b.String()
}

func localFilesTableSpec() Table {
	return Table{
		Name:       localFilesTable,
		PrimaryKey: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "string"},
			{Name: "feed", Type: "string"},
			{Name: "role", Type: "string"},
			{Name: "relative_path", Type: "string"},
			{Name: "bytes", Type: "integer"},
			{Name: "modified_at", Type: "string"},
			{Name: "content_sha256", Type: "string"},
			{Name: "derived", Type: "boolean"},
		},
	}
}

func (k *localFilesKind) settings(src Source) (LocalFilesSettings, []Stream, error) {
	if src.Secret != "" {
		return LocalFilesSettings{}, nil, invalid("a local files connector takes no key")
	}
	return explainLocalSettings(src.Settings, k.maxPDFBytes())
}

func explainLocalSettings(raw json.RawMessage, maxPDFBytes int64) (LocalFilesSettings, []Stream, error) {
	dec := json.NewDecoder(bytes.NewReader(orEmpty(raw)))
	dec.DisallowUnknownFields()
	var settings LocalFilesSettings
	if err := dec.Decode(&settings); err != nil {
		return LocalFilesSettings{}, nil, invalid("a local files connector takes feeds, include_derived, allow_empty and only")
	}
	var extra json.RawMessage
	if err := dec.Decode(&extra); err != io.EOF {
		return LocalFilesSettings{}, nil, invalid("a local files connector takes feeds, include_derived, allow_empty and only")
	}
	if len(settings.Feeds) == 0 {
		return LocalFilesSettings{}, nil, invalid("name at least one feed")
	}
	seenFeed := map[string]bool{}
	for i := range settings.Feeds {
		feed := &settings.Feeds[i]
		if !localNamePattern.MatchString(feed.Name) {
			return LocalFilesSettings{}, nil, invalid("a feed name must match %s", localNamePattern)
		}
		if seenFeed[feed.Name] {
			return LocalFilesSettings{}, nil, invalid("feed %s is named twice", feed.Name)
		}
		seenFeed[feed.Name] = true
		if feed.Buckets == 0 {
			feed.Buckets = 1
		}
		if feed.Buckets < 1 || feed.Buckets > 8 {
			return LocalFilesSettings{}, nil, invalid("feed %s buckets must be from 1 to 8", feed.Name)
		}
		if feed.PdfBuckets < 0 || feed.PdfBuckets > 8 {
			return LocalFilesSettings{}, nil, invalid("feed %s pdf_buckets must be from 0 to 8", feed.Name)
		}
		streamDerived := map[string]bool{}
		for _, role := range feed.Roles {
			if !localNamePattern.MatchString(role.Role) {
				return LocalFilesSettings{}, nil, invalid("feed %s has a role name that must match %s", feed.Name, localNamePattern)
			}
			if role.Match == "" {
				return LocalFilesSettings{}, nil, invalid("feed %s role %s needs a match", feed.Name, role.Role)
			}
			if _, err := path.Match(role.Match, "x"); err != nil {
				return LocalFilesSettings{}, nil, invalid("feed %s role %s match %q is not a path.Match pattern", feed.Name, role.Role, role.Match)
			}
			if role.Stream == "" {
				continue
			}
			if !localStreamPattern.MatchString(role.Stream) {
				return LocalFilesSettings{}, nil, invalid("feed %s stream %q must match %s", feed.Name, role.Stream, localStreamPattern)
			}
			if reservedLocalStream(role.Stream) {
				return LocalFilesSettings{}, nil, invalid("feed %s stream %q is reserved", feed.Name, role.Stream)
			}
			if derived, ok := streamDerived[role.Stream]; ok && derived != role.Derived {
				return LocalFilesSettings{}, nil, invalid("feed %s stream %s is used by both a derived rule and a rule that is not derived", feed.Name, role.Stream)
			}
			streamDerived[role.Stream] = role.Derived
		}
	}
	if len(settings.Only) > 0 {
		onlyFeeds := map[string]bool{}
		for i, item := range settings.Only {
			if !seenFeed[item.Feed] {
				return LocalFilesSettings{}, nil, invalid("only must name exactly this connector's feeds, no feed missing or extra")
			}
			cleaned, err := cleanLocalPath(item.Path)
			if err != nil {
				return LocalFilesSettings{}, nil, err
			}
			settings.Only[i].Path = cleaned
			onlyFeeds[item.Feed] = true
		}
		if len(onlyFeeds) != len(seenFeed) {
			return LocalFilesSettings{}, nil, invalid("only must name exactly this connector's feeds, no feed missing or extra")
		}
	}
	streams, err := localStreams(settings, maxPDFBytes)
	if err != nil {
		return LocalFilesSettings{}, nil, err
	}
	return settings, streams, nil
}

func reservedLocalStream(name string) bool {
	switch name {
	case "text", "derived", "pdf":
		return true
	}
	rest, ok := strings.CutPrefix(name, "text_")
	if !ok || rest == "" {
		return false
	}
	for _, r := range rest {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func cleanLocalPath(p string) (string, error) {
	if p == "" || strings.Contains(p, `\`) || path.IsAbs(p) {
		return "", invalid("an only path must stay inside its feed")
	}
	cleaned := path.Clean(p)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", invalid("an only path must stay inside its feed")
	}
	return cleaned, nil
}

func cleanExcludePath(p string) (string, error) {
	if p == "" || strings.Contains(p, `\`) || path.IsAbs(p) || filepath.IsAbs(p) {
		return "", invalid("an excluded subfolder must stay inside its feed")
	}
	cleaned := path.Clean(filepath.ToSlash(p))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", invalid("an excluded subfolder must stay inside its feed")
	}
	return cleaned, nil
}

func localStreams(settings LocalFilesSettings, maxPDFBytes int64) ([]Stream, error) {
	var out []Stream
	seen := map[string]bool{}
	add := func(feed, name, what string, format Format, description string) error {
		if seen[name] {
			return invalid("stream %s is used by more than one feed", name)
		}
		if !streamNameRE.MatchString(name) {
			return invalid("stream %s is not a valid stream name", name)
		}
		seen[name] = true
		out = append(out, Stream{
			Name: name, Table: localFilesTable, Title: feed + " " + what, Format: format,
			Description: description,
		})
		return nil
	}
	addText := func(feed, name, what string) error {
		return add(feed, name, what, Markdown,
			"Markdown files from the "+feed+" feed ("+what+"). Each document starts with the file's feed path, modification time and role.")
	}
	pdfLimit := formatLocalPDFLimit(maxPDFBytes)
	addPDF := func(feed, name, what string) error {
		return add(feed, name, what, PDF,
			"Each PDF of at most "+pdfLimit+" from the "+feed+" feed, stored as the file itself: "+
				"its text is read once, page by page, as an uploaded PDF's is. A scan with no text layer, or an "+
				"encrypted or damaged PDF, is kept but has no text to read.")
	}
	for _, feed := range settings.Feeds {
		named := map[string]bool{}
		var order []string
		bareDerived := false
		for _, role := range feed.Roles {
			if role.Stream == "" {
				if role.Derived {
					bareDerived = true
				}
				continue
			}
			if _, ok := named[role.Stream]; ok {
				continue
			}
			named[role.Stream] = role.Derived
			order = append(order, role.Stream)
		}
		for _, stream := range order {
			if named[stream] && !settings.IncludeDerived {
				continue
			}
			if err := addText(feed.Name, feed.Name+"_"+stream, stream); err != nil {
				return nil, err
			}
		}
		if feed.Buckets <= 1 {
			if err := addText(feed.Name, feed.Name+"_text", "text"); err != nil {
				return nil, err
			}
		} else {
			for bucket := 1; bucket <= feed.Buckets; bucket++ {
				if err := addText(feed.Name, fmt.Sprintf("%s_text_%d", feed.Name, bucket), fmt.Sprintf("text %d", bucket)); err != nil {
					return nil, err
				}
			}
		}
		if bareDerived && settings.IncludeDerived {
			if err := addText(feed.Name, feed.Name+"_derived", "derived"); err != nil {
				return nil, err
			}
		}
		switch {
		case feed.PdfBuckets == 1:
			if err := addPDF(feed.Name, feed.Name+"_pdf", "pdf"); err != nil {
				return nil, err
			}
		case feed.PdfBuckets >= 2:
			for bucket := 1; bucket <= feed.PdfBuckets; bucket++ {
				if err := addPDF(feed.Name, fmt.Sprintf("%s_pdf_%d", feed.Name, bucket), fmt.Sprintf("pdf %d", bucket)); err != nil {
					return nil, err
				}
			}
		}
	}
	return out, nil
}

func formatLocalPDFLimit(n int64) string {
	if n >= 1<<20 && n%(1<<20) == 0 {
		return fmt.Sprintf("%d MiB", n>>20)
	}
	return fmt.Sprintf("%d bytes", n)
}

// roots checks that the sources folder and every feed folder exist, are
// directories, and stay inside the sources folder after symlinks resolve.
func (k *localFilesKind) roots(settings LocalFilesSettings) error {
	base, err := k.resolveBase()
	if err != nil {
		return err
	}
	for _, feed := range settings.Feeds {
		if _, _, err := resolveFeed(base, feed.Name); err != nil {
			return err
		}
	}
	return nil
}

// collectMode chooses how collect treats empty, only and cap rules.
type collectMode int

const (
	collectPrepare collectMode = iota // path checks only
	collectSync                       // preflight fails the sync
	collectDry                        // record would-stop lines; still succeed
)

// walk lists every owned folder and refuses a symlink that leaves its feed,
// unless the target is an excluded subfolder. Used by Prepare; it does not
// apply the empty, cap or only rules.
func (k *localFilesKind) walk(settings LocalFilesSettings, _ bool) error {
	_, _, _, err := k.collect(settings, collectPrepare)
	return err
}

type localCandidate struct {
	feed       string
	rel        string
	lexical    string
	role       string
	derived    bool
	stream     string // named stream for text; unused for PDFs
	order      int
	buckets    int
	pdfBuckets int
	size       int64
	isPDF      bool
}

type localPlanned struct {
	localCandidate
	id       string
	target   string
	required bool // named by only: invalid UTF-8 / mid-read PDF fail instead of being left out
}

func (k *localFilesKind) collect(settings LocalFilesSettings, mode collectMode) ([]localPlanned, []localFeedReport, []string, error) {
	base, err := k.resolveBase()
	if err != nil {
		return nil, nil, nil, err
	}
	var planned []localPlanned
	var reports []localFeedReport
	var stops []string
	counts := map[string]int{}
	for i, feed := range settings.Feeds {
		lexical, resolved, err := resolveFeed(base, feed.Name)
		if err != nil {
			return nil, nil, nil, err
		}
		roots, err := k.excludeRoots(feed.Name, lexical)
		if err != nil {
			return nil, nil, nil, err
		}
		found, marker, left, err := k.walkFeed(feed.Name, lexical, resolved, roots)
		if err != nil {
			return nil, nil, nil, err
		}
		candidates := make([]localCandidate, 0, len(found))
		byPath := map[string]bool{}
		for _, file := range found {
			role, derived, stream := matchLocalRole(file.name, feed.Roles)
			candidates = append(candidates, localCandidate{
				feed: feed.Name, rel: file.rel, lexical: file.lexical, role: role, derived: derived, stream: stream,
				order: i, buckets: feed.Buckets, pdfBuckets: feed.PdfBuckets, size: file.size, isPDF: file.isPDF,
			})
			byPath[file.rel] = true
		}
		only := map[string]bool{}
		if len(settings.Only) > 0 {
			for _, item := range settings.Only {
				if item.Feed == feed.Name {
					only[item.Path] = true
				}
			}
		}
		maxPDF := k.maxPDFBytes()
		var eligible []localCandidate
		for _, file := range candidates {
			if file.isPDF {
				if feed.PdfBuckets < 1 {
					left.PdfOff++
					continue
				}
				if file.derived {
					left.PdfDerived++
					continue
				}
				if len(settings.Only) > 0 && !only[file.rel] {
					left.NotSelected++
					continue
				}
				if file.size == 0 {
					left.Empty++
					continue
				}
				if file.size > maxPDF {
					left.PdfOverSize++
					continue
				}
				eligible = append(eligible, file)
				continue
			}
			if file.derived && !settings.IncludeDerived {
				left.DerivedOff++
				continue
			}
			if len(settings.Only) > 0 && !only[file.rel] {
				left.NotSelected++
				continue
			}
			if file.size == 0 {
				left.Empty++
				continue
			}
			eligible = append(eligible, file)
		}
		rep := localFeedReport{name: feed.Name, marker: marker, candidates: len(eligible), left: left}
		// An only entry has to be a file this feed would import. Missing,
		// left out, or derived while include_derived is false fails here,
		// before any row is written, even when an empty feed would be allowed.
		onlyStopped := false
		if mode != collectPrepare && len(settings.Only) > 0 {
			eligiblePath := map[string]bool{}
			for _, file := range eligible {
				eligiblePath[file.rel] = true
			}
			for _, item := range settings.Only {
				if item.Feed != feed.Name {
					continue
				}
				var stop error
				switch {
				case !byPath[item.Path]:
					stop = refused(nil, "an only file in feed %s was not found", feed.Name)
				case !eligiblePath[item.Path]:
					stop = refused(nil, "an only file in feed %s is not eligible", feed.Name)
				}
				if stop == nil {
					continue
				}
				if mode == collectDry {
					stops = append(stops, fmt.Sprintf("feed %s: a sync would stop: %s", feed.Name, stop.Error()))
					onlyStopped = true
					continue
				}
				return nil, nil, nil, localFeedErr(feed.Name, stop)
			}
		}
		if mode != collectPrepare && len(eligible) == 0 && !onlyStopped {
			var stop error
			switch {
			case !settings.AllowEmpty:
				stop = refused(nil, "feed %s has no files", feed.Name)
			case !marker:
				stop = refused(nil, "feed %s has no files and no .foundry-source marker", feed.Name)
			}
			if stop != nil {
				if mode == collectDry {
					stops = append(stops, fmt.Sprintf("feed %s: a sync would stop: %s", feed.Name, stop.Error()))
				} else {
					return nil, nil, nil, localFeedErr(feed.Name, stop)
				}
			}
		}
		reports = append(reports, rep)
		for _, file := range eligible {
			item := localPlanned{localCandidate: file, id: localFileID(file.feed, file.role, file.rel), required: only[file.rel]}
			item.target = localTargetStream(item)
			counts[item.target]++
			planned = append(planned, item)
		}
	}
	if mode != collectPrepare {
		limit := k.cap()
		seen := map[string]bool{}
		for _, file := range planned {
			if counts[file.target] <= limit || seen[file.target] {
				continue
			}
			seen[file.target] = true
			stop := refused(nil, "feed %s stream %s has %d files, over the cap of %d", file.feed, file.target, counts[file.target], limit)
			if mode == collectDry {
				stops = append(stops, fmt.Sprintf("feed %s: a sync would stop: %s", file.feed, stop.Error()))
				continue
			}
			return nil, nil, nil, localFeedErr(file.feed, stop)
		}
	}
	if mode == collectSync {
		slices.SortFunc(planned, func(a, b localPlanned) int {
			return cmp.Or(cmp.Compare(a.order, b.order), strings.Compare(a.rel, b.rel))
		})
	} else {
		planned = nil
	}
	return planned, reports, stops, nil
}

func localTargetStream(file localPlanned) string {
	if file.isPDF {
		if file.pdfBuckets <= 1 {
			return file.feed + "_pdf"
		}
		return fmt.Sprintf("%s_pdf_%d", file.feed, localBucket(file.id, file.pdfBuckets))
	}
	if file.stream != "" {
		return file.feed + "_" + file.stream
	}
	if file.derived {
		return file.feed + "_derived"
	}
	if file.buckets <= 1 {
		return file.feed + "_text"
	}
	return fmt.Sprintf("%s_text_%d", file.feed, localBucket(file.id, file.buckets))
}

func localBucket(id string, buckets int) int {
	sum := sha256.Sum256([]byte(id))
	n := binary.BigEndian.Uint64(sum[:8])
	return int(n%uint64(buckets)) + 1
}

func matchLocalRole(name string, roles []LocalFilesRole) (role string, derived bool, stream string) {
	for _, rule := range roles {
		ok, err := path.Match(rule.Match, name)
		if err != nil || !ok {
			continue
		}
		return rule.Role, rule.Derived, rule.Stream
	}
	return "unknown", false, ""
}

func (k *localFilesKind) resolveBase() (string, error) {
	resolved, err := filepath.EvalSymlinks(k.sourcesBase())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", refused(nil, "the sources folder is missing")
		}
		return "", refused(nil, "the sources folder is not a directory")
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", refused(nil, "the sources folder is not a directory")
	}
	return filepath.Clean(resolved), nil
}

func resolveFeed(base, name string) (lexical, resolved string, err error) {
	lexical = filepath.Join(base, name)
	info, err := os.Lstat(lexical)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", refused(nil, "feed %s has no folder", name)
		}
		return "", "", refused(nil, "feed %s has no folder", name)
	}
	resolved, err = filepath.EvalSymlinks(lexical)
	if err != nil {
		return "", "", refused(nil, "feed %s is outside the sources folder", name)
	}
	resolved = filepath.Clean(resolved)
	stat, err := os.Stat(resolved)
	if err != nil || !stat.IsDir() {
		return "", "", refused(nil, "feed %s is not a directory", name)
	}
	if !withinDir(base, resolved) {
		return "", "", refused(nil, "feed %s is outside the sources folder", name)
	}
	// A feed path that is not the folder itself (a file where the folder
	// should be) is already rejected. Lstat of a symlink to a file is not
	// a directory after Stat. A symlink to a directory outside fails withinDir.
	_ = info
	return lexical, resolved, nil
}

func (k *localFilesKind) excludeRoots(feed, lexical string) ([]string, error) {
	var roots []string
	for _, sub := range k.opts.Exclude[feed] {
		cleaned, err := cleanExcludePath(sub)
		if err != nil {
			return nil, err
		}
		full := filepath.Join(lexical, filepath.FromSlash(cleaned))
		info, err := os.Lstat(full)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, refused(nil, "feed %s has an excluded subfolder that could not be read", feed)
		}
		resolved, err := filepath.EvalSymlinks(full)
		if err != nil {
			return nil, refused(nil, "feed %s has an excluded subfolder outside the feed", feed)
		}
		stat, err := os.Stat(resolved)
		if err != nil || !stat.IsDir() {
			return nil, refused(nil, "feed %s excludes %q, which is not a directory", feed, cleaned)
		}
		_ = info
		roots = append(roots, filepath.Clean(resolved))
	}
	return roots, nil
}

type walkedFile struct {
	name    string
	rel     string
	lexical string
	size    int64
	isPDF   bool
}

func (k *localFilesKind) walkFeed(feed, lexicalRoot, resolvedRoot string, exclude []string) ([]walkedFile, bool, localLeftOut, error) {
	var files []walkedFile
	var marker bool
	var left localLeftOut
	seen := map[string]struct{}{}
	var walk func(lexical, rel string) error
	walk = func(lexical, rel string) error {
		resolved, err := filepath.EvalSymlinks(lexical)
		if err != nil {
			return refused(nil, "feed %s has a file outside its folder", feed)
		}
		resolved = filepath.Clean(resolved)
		if _, ok := seen[resolved]; ok {
			return nil
		}
		seen[resolved] = struct{}{}
		if underAny(resolved, exclude) {
			return nil
		}
		if !withinDir(resolvedRoot, resolved) {
			return refused(nil, "feed %s has a file outside its folder", feed)
		}
		entries, err := os.ReadDir(lexical)
		if err != nil {
			return refused(nil, "a folder in feed %s could not be listed", feed)
		}
		slices.SortFunc(entries, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
		for _, entry := range entries {
			name := entry.Name()
			nextLexical := filepath.Join(lexical, name)
			nextRel := name
			if rel != "" {
				nextRel = rel + "/" + name
			}
			// Names that start with a dot are left out at any depth, and a
			// dot folder is not listed. The feed-root marker is the exception:
			// it is opened and never imported or counted.
			if strings.HasPrefix(name, ".") && !(rel == "" && name == localFilesMarker) {
				left.DotName++
				continue
			}
			target, err := filepath.EvalSymlinks(nextLexical)
			if err != nil {
				// The entry is there but its target is not, the usual case
				// for a link to a path that does not exist in this container.
				// A link that does resolve to somewhere outside still fails below.
				left.NoTarget++
				continue
			}
			target = filepath.Clean(target)
			if underAny(target, exclude) {
				left.ExcludedSubfolder++
				continue
			}
			if !withinDir(resolvedRoot, target) {
				return refused(nil, "feed %s has a file outside its folder", feed)
			}
			info, err := os.Stat(target)
			if err != nil {
				return refused(nil, "feed %s has a file outside its folder", feed)
			}
			if rel == "" && name == localFilesMarker {
				marker = k.markerPresent(nextLexical)
				continue
			}
			if info.IsDir() {
				if err := walk(nextLexical, nextRel); err != nil {
					return err
				}
				continue
			}
			if !info.Mode().IsRegular() {
				left.NotRegular++
				continue
			}
			if localPDFName(name) {
				files = append(files, walkedFile{name: name, rel: nextRel, lexical: nextLexical, size: info.Size(), isPDF: true})
				continue
			}
			if !localTextName(name) {
				left.OtherType++
				continue
			}
			files = append(files, walkedFile{name: name, rel: nextRel, lexical: nextLexical, size: info.Size()})
		}
		return nil
	}
	if err := walk(lexicalRoot, ""); err != nil {
		return nil, false, localLeftOut{}, err
	}
	return files, marker, left, nil
}

// markerPresent is true when path is a regular file that can be opened. It
// opens and closes the handle and reads no bytes.
func (k *localFilesKind) markerPresent(path string) bool {
	f, err := k.open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	return true
}

func localTextName(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".md", ".markdown", ".txt":
		return true
	}
	return false
}

func localPDFName(name string) bool {
	return strings.ToLower(path.Ext(name)) == ".pdf"
}

func withinDir(root, candidate string) bool {
	root = filepath.Clean(root)
	candidate = filepath.Clean(candidate)
	if candidate == root {
		return true
	}
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func underAny(candidate string, roots []string) bool {
	for _, root := range roots {
		if withinDir(root, candidate) {
			return true
		}
	}
	return false
}

type publishResult struct {
	leftOut    bool
	leftReason string // empty, pdf_over_size, or not_utf8 when leftOut
	offered    bool
	truncated  bool
}

// publishFile writes one file's row and offers its document. leftOut is a
// text file whose kept text is not UTF-8, or a PDF that became empty or over
// the size limit between listing and read: it gets no row and no document,
// and the caller counts it. An only entry (file.required) fails the sync
// instead.
func (k *localFilesKind) publishFile(ctx context.Context, file localPlanned, w RowWriter, docs DocumentWriter) (publishResult, error) {
	base, err := k.resolveBase()
	if err != nil {
		return publishResult{}, err
	}
	_, resolvedFeed, err := resolveFeed(base, file.feed)
	if err != nil {
		return publishResult{}, err
	}
	roots, err := k.excludeRoots(file.feed, filepath.Join(base, file.feed))
	if err != nil {
		return publishResult{}, err
	}
	if err := confirmLocal(file.lexical, file.feed, resolvedFeed, roots); err != nil {
		return publishResult{}, k.readFailure(ctx, file, err)
	}
	var body []byte
	var size int64
	var sum [32]byte
	var at time.Time
	if file.isPDF {
		body, size, sum, at, err = k.readLocalPDFStable(file.lexical, k.maxPDFBytes())
		if err != nil {
			if errors.Is(err, errLocalEmpty) || errors.Is(err, errLocalPDFOverSize) {
				if file.required {
					return publishResult{}, k.readFailure(ctx, file, err)
				}
				reason := "empty"
				if errors.Is(err, errLocalPDFOverSize) {
					reason = "pdf_over_size"
				}
				return publishResult{leftOut: true, leftReason: reason}, nil
			}
			return publishResult{}, k.readFailure(ctx, file, err)
		}
	} else {
		body, size, sum, at, err = k.readLocalStable(file.lexical, k.maxBytes())
		if err != nil {
			return publishResult{}, k.readFailure(ctx, file, err)
		}
	}
	if err := confirmLocal(file.lexical, file.feed, resolvedFeed, roots); err != nil {
		return publishResult{}, k.readFailure(ctx, file, err)
	}
	title := path.Base(file.rel)
	version := localFileVersion(sum, at, file.role, title)
	var text []byte
	truncated := false
	if file.isPDF {
		text = body
	} else {
		if !utf8.Valid(body) {
			if file.required {
				return publishResult{}, k.readFailure(ctx, file, errLocalUTF8)
			}
			return publishResult{leftOut: true, leftReason: "not_utf8"}, nil
		}
		text = localFileText(file.feed, file.rel, file.role, at, body)
		truncated = int64(len(text)) > k.maxBytes()
	}
	if err := w.Write(map[string]any{
		"id": file.id, "feed": file.feed, "role": file.role, "relative_path": file.rel,
		"bytes": size, "modified_at": localInstant(at),
		"content_sha256": hex.EncodeToString(sum[:]), "derived": file.derived,
	}); err != nil {
		return publishResult{}, err
	}
	out := publishResult{truncated: truncated, offered: true}
	if !docs.Want(file.target, file.id, version) {
		return out, nil
	}
	return out, docs.Put(ctx, file.target, Document{
		ExternalID: file.id, Version: version, At: at, Title: title, Text: text,
	})
}

func (k *localFilesKind) readFailure(ctx context.Context, file localPlanned, err error) error {
	reason := localReadReason(err)
	log.From(ctx).Warn("local files read failed", "feed", file.feed, "id", file.id, "reason", reason)
	return refused(nil, "feed %s document %s: %s", file.feed, file.id, reason)
}

func localReadReason(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "permission denied"
	case errors.Is(err, os.ErrNotExist):
		return "gone"
	case errors.Is(err, errLocalChanged):
		return "changed while it was read"
	case errors.Is(err, errLocalOutside):
		return "outside the feed folder"
	case errors.Is(err, errLocalUTF8):
		return "not UTF-8"
	case errors.Is(err, errLocalEmpty):
		return "empty"
	case errors.Is(err, errLocalPDFOverSize):
		return "over the PDF size limit"
	default:
		return "unreadable"
	}
}

func confirmLocal(lexical, feed, feedResolved string, exclude []string) error {
	if feedResolved == "" {
		return refused(nil, "feed %s has no folder", feed)
	}
	resolved, err := filepath.EvalSymlinks(lexical)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return err
		}
		return errLocalOutside
	}
	resolved = filepath.Clean(resolved)
	if underAny(resolved, exclude) || !withinDir(feedResolved, resolved) {
		return errLocalOutside
	}
	return nil
}

// readLocalPDFStable reads a PDF until its size and modification time agree.
// It refuses a zero-byte file and one over maxBytes. At most maxBytes+1 bytes
// are ever read from the handle, so a file that grows mid-read cannot fill
// memory. The returned body is the file whole.
func (k *localFilesKind) readLocalPDFStable(path string, maxBytes int64) (body []byte, size int64, sum [32]byte, at time.Time, err error) {
	var last error
	for attempt := 0; attempt < localFilesReadAttempts; attempt++ {
		before, err := os.Stat(path)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		body, size, sum, err = k.readLocalPDFCapped(path, maxBytes)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		after, err := os.Stat(path)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		at = after.ModTime().UTC().Truncate(time.Microsecond)
		if before.Size() == after.Size() && size == after.Size() && before.ModTime().UTC().Truncate(time.Microsecond).Equal(at) {
			return body, size, sum, at, nil
		}
		last = errLocalChanged
	}
	if last == nil {
		last = errLocalChanged
	}
	return nil, 0, [32]byte{}, time.Time{}, last
}

// readLocalPDFCapped opens path, checks its size, and reads at most
// maxBytes+1 bytes. A zero-byte or over-limit file is refused without holding
// more than that bound.
func (k *localFilesKind) readLocalPDFCapped(path string, maxBytes int64) (kept []byte, size int64, sum [32]byte, err error) {
	f, err := k.open(path)
	if err != nil {
		return nil, 0, [32]byte{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, [32]byte{}, err
	}
	if !info.Mode().IsRegular() {
		return nil, 0, [32]byte{}, errLocalOutside
	}
	if info.Size() == 0 {
		return nil, 0, [32]byte{}, errLocalEmpty
	}
	if info.Size() > maxBytes {
		return nil, 0, [32]byte{}, errLocalPDFOverSize
	}
	h := sha256.New()
	limit := maxBytes + 1
	buf := make([]byte, 32<<10)
	for {
		room := limit - int64(len(kept))
		if room <= 0 {
			return nil, 0, [32]byte{}, errLocalPDFOverSize
		}
		if int64(len(buf)) > room {
			buf = buf[:room]
		}
		n, rerr := f.Read(buf)
		if n > 0 {
			kept = append(kept, buf[:n]...)
			if int64(len(kept)) > maxBytes {
				return nil, 0, [32]byte{}, errLocalPDFOverSize
			}
			if _, werr := h.Write(buf[:n]); werr != nil {
				return nil, 0, [32]byte{}, werr
			}
			size += int64(n)
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return nil, 0, [32]byte{}, rerr
		}
	}
	if size == 0 {
		return nil, 0, [32]byte{}, errLocalEmpty
	}
	copy(sum[:], h.Sum(nil))
	return kept, size, sum, nil
}

// readLocalStable reads path until its size and modification time agree
// across the read. It hashes the whole file as a stream and keeps at most
// maxBytes of the body. When the file is longer, the kept part is cut back
// to the last complete character. The returned size is the file's full size.
func (k *localFilesKind) readLocalStable(path string, maxBytes int64) (body []byte, size int64, sum [32]byte, at time.Time, err error) {
	var last error
	for attempt := 0; attempt < localFilesReadAttempts; attempt++ {
		before, err := os.Stat(path)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		body, size, sum, err = k.readLocalCapped(path, maxBytes)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		after, err := os.Stat(path)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		at = after.ModTime().UTC().Truncate(time.Microsecond)
		if before.Size() == after.Size() && size == after.Size() && before.ModTime().UTC().Truncate(time.Microsecond).Equal(at) {
			return body, size, sum, at, nil
		}
		last = errLocalChanged
	}
	if last == nil {
		last = errLocalChanged
	}
	return nil, 0, [32]byte{}, time.Time{}, last
}

// readLocalCapped hashes every byte of path and returns at most maxBytes of
// its body. A file longer than that is cut back so the kept bytes end on a
// character boundary.
func (k *localFilesKind) readLocalCapped(path string, maxBytes int64) (kept []byte, size int64, sum [32]byte, err error) {
	f, err := k.open(path)
	if err != nil {
		return nil, 0, [32]byte{}, err
	}
	defer f.Close()
	h := sha256.New()
	buf := make([]byte, 32<<10)
	var next byte
	more := false
	for {
		n, rerr := f.Read(buf)
		if n > 0 {
			if _, werr := h.Write(buf[:n]); werr != nil {
				return nil, 0, [32]byte{}, werr
			}
			size += int64(n)
			if !more {
				room := maxBytes - int64(len(kept))
				if int64(n) <= room {
					kept = append(kept, buf[:n]...)
				} else {
					take := int(room)
					if take > 0 {
						kept = append(kept, buf[:take]...)
					}
					next = buf[take]
					more = true
				}
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return nil, 0, [32]byte{}, rerr
		}
	}
	if more {
		kept = trimPartialRune(kept, next)
	}
	copy(sum[:], h.Sum(nil))
	return kept, size, sum, nil
}

// trimPartialRune drops the incomplete character at the end of kept when
// next, the first byte not kept, continues it.
func trimPartialRune(kept []byte, next byte) []byte {
	for len(kept) > 0 && !utf8.RuneStart(next) {
		next = kept[len(kept)-1]
		kept = kept[:len(kept)-1]
	}
	return kept
}

func localFileID(feed, role, rel string) string {
	sum := sha256.New()
	sum.Write([]byte(feed))
	sum.Write([]byte{0})
	sum.Write([]byte(rel))
	return feed + "." + role + "." + hex.EncodeToString(sum.Sum(nil))
}

func localFileVersion(digest [32]byte, at time.Time, role, title string) string {
	sum := sha256.New()
	sum.Write(digest[:])
	sum.Write([]byte{0})
	sum.Write([]byte(localInstant(at)))
	sum.Write([]byte{0})
	sum.Write([]byte(role))
	sum.Write([]byte{0})
	sum.Write([]byte(title))
	return "r1." + hex.EncodeToString(sum.Sum(nil))
}

func localInstant(at time.Time) string {
	return at.UTC().Truncate(time.Microsecond).Format("2006-01-02T15:04:05.000000Z")
}

func localFileText(feed, rel, role string, at time.Time, body []byte) []byte {
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Source: %s/%s\nModified: %s\nRole: %s\n\n", feed, rel, localInstant(at), role)
	buf.Write(body)
	return buf.Bytes()
}

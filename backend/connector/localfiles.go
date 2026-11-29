package connector

import (
	"bytes"
	"cmp"
	"context"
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
	localFilesTable                 = "files"
	// localFilesMarker proves an empty feed folder is the source and not an
	// unmounted folder. It is read and never imported.
	localFilesMarker       = ".foundry-source"
	localFilesReadAttempts = 4
)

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
	Name    string           `json:"name"`
	Buckets int              `json:"buckets"`
	Roles   []LocalFilesRole `json:"roles,omitempty"`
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
	localNamePattern   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,19}$`)
	localStreamPattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,10}$`)
	errLocalChanged    = errors.New("changed while it was read")
	errLocalOutside    = errors.New("outside the feed folder")
	errLocalUTF8       = errors.New("not UTF-8")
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
	if err := k.roots(settings); err != nil {
		return Discovery{}, err
	}
	return Discovery{Tables: []Table{localFilesTableSpec()}}, nil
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
	settings, _, err := k.settings(src)
	if err != nil {
		return tables, err
	}
	files, skipped, err := k.plan(settings)
	if err != nil {
		return tables, err
	}
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return tables, err
		}
		leftOut, err := k.publishFile(ctx, file, w, docs)
		if err != nil {
			return tables, err
		}
		if leftOut {
			skipped[file.feed]++
		}
	}
	for _, feed := range settings.Feeds {
		if n := skipped[feed.Name]; n > 0 {
			log.From(ctx).Info("local files left files out", "feed", feed.Name, "left_out", n)
		}
	}
	return []Table{localFilesTableSpec()}, nil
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
	return explainLocalSettings(src.Settings)
}

func explainLocalSettings(raw json.RawMessage) (LocalFilesSettings, []Stream, error) {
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
	streams, err := localStreams(settings)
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

func localStreams(settings LocalFilesSettings) ([]Stream, error) {
	var out []Stream
	seen := map[string]bool{}
	add := func(feed, name, what string) error {
		if seen[name] {
			return invalid("stream %s is used by more than one feed", name)
		}
		if !streamNameRE.MatchString(name) {
			return invalid("stream %s is not a valid stream name", name)
		}
		seen[name] = true
		out = append(out, Stream{
			Name: name, Table: localFilesTable, Title: feed + " " + what, Format: Markdown,
			Description: "Markdown files from the " + feed + " feed (" + what + "). Each document starts with the file's feed path, modification time and role.",
		})
		return nil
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
			if err := add(feed.Name, feed.Name+"_"+stream, stream); err != nil {
				return nil, err
			}
		}
		if feed.Buckets <= 1 {
			if err := add(feed.Name, feed.Name+"_text", "text"); err != nil {
				return nil, err
			}
		} else {
			for bucket := 1; bucket <= feed.Buckets; bucket++ {
				if err := add(feed.Name, fmt.Sprintf("%s_text_%d", feed.Name, bucket), fmt.Sprintf("text %d", bucket)); err != nil {
					return nil, err
				}
			}
		}
		if bareDerived && settings.IncludeDerived {
			if err := add(feed.Name, feed.Name+"_derived", "derived"); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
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

// walk lists every owned folder and refuses a symlink that leaves its feed,
// unless the target is an excluded subfolder. sync is false for settings
// checks, which do not apply the empty, cap or only rules.
func (k *localFilesKind) walk(settings LocalFilesSettings, sync bool) error {
	_, _, err := k.collect(settings, sync)
	return err
}

type localCandidate struct {
	feed    string
	rel     string
	lexical string
	role    string
	derived bool
	stream  string // named stream, empty when the file uses a default stream
	order   int
	buckets int
}

type localPlanned struct {
	localCandidate
	id       string
	target   string
	required bool // named by only: invalid UTF-8 fails the sync instead of being left out
}

func (k *localFilesKind) plan(settings LocalFilesSettings) ([]localPlanned, map[string]int, error) {
	return k.collect(settings, true)
}

func (k *localFilesKind) collect(settings LocalFilesSettings, sync bool) ([]localPlanned, map[string]int, error) {
	base, err := k.resolveBase()
	if err != nil {
		return nil, nil, err
	}
	var planned []localPlanned
	skipped := map[string]int{}
	counts := map[string]int{}
	for i, feed := range settings.Feeds {
		lexical, resolved, err := resolveFeed(base, feed.Name)
		if err != nil {
			return nil, nil, err
		}
		roots, err := k.excludeRoots(feed.Name, lexical)
		if err != nil {
			return nil, nil, err
		}
		found, marker, leftOut, err := walkFeed(feed.Name, lexical, resolved, roots)
		if err != nil {
			return nil, nil, err
		}
		skipped[feed.Name] = leftOut
		candidates := make([]localCandidate, 0, len(found))
		byPath := map[string]bool{}
		for _, file := range found {
			role, derived, stream := matchLocalRole(file.name, feed.Roles)
			candidates = append(candidates, localCandidate{
				feed: feed.Name, rel: file.rel, lexical: file.lexical, role: role, derived: derived, stream: stream,
				order: i, buckets: feed.Buckets,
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
		var eligible []localCandidate
		for _, file := range candidates {
			if file.derived && !settings.IncludeDerived {
				continue
			}
			if len(settings.Only) > 0 && !only[file.rel] {
				continue
			}
			eligible = append(eligible, file)
		}
		// An only entry has to be a file this feed would import. Missing,
		// left out, or derived while include_derived is false fails here,
		// before any row is written, even when an empty feed would be allowed.
		if sync && len(settings.Only) > 0 {
			eligiblePath := map[string]bool{}
			for _, file := range eligible {
				eligiblePath[file.rel] = true
			}
			for _, item := range settings.Only {
				if item.Feed != feed.Name {
					continue
				}
				if !byPath[item.Path] {
					return nil, nil, refused(nil, "an only file in feed %s was not found", feed.Name)
				}
				if !eligiblePath[item.Path] {
					return nil, nil, refused(nil, "an only file in feed %s is not eligible", feed.Name)
				}
			}
		}
		if sync && len(eligible) == 0 {
			if !settings.AllowEmpty {
				return nil, nil, refused(nil, "feed %s has no files", feed.Name)
			}
			if !marker {
				return nil, nil, refused(nil, "feed %s has no files and no .foundry-source marker", feed.Name)
			}
		}
		for _, file := range eligible {
			item := localPlanned{localCandidate: file, id: localFileID(file.feed, file.role, file.rel), required: only[file.rel]}
			item.target = localTargetStream(item)
			counts[item.target]++
			planned = append(planned, item)
		}
	}
	if sync {
		limit := k.cap()
		for _, file := range planned {
			if counts[file.target] > limit {
				return nil, nil, refused(nil, "feed %s stream %s has %d files, over the cap of %d", file.feed, file.target, counts[file.target], limit)
			}
		}
	}
	slices.SortFunc(planned, func(a, b localPlanned) int {
		return cmp.Or(cmp.Compare(a.order, b.order), strings.Compare(a.rel, b.rel))
	})
	return planned, skipped, nil
}

func localTargetStream(file localPlanned) string {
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
}

func walkFeed(feed, lexicalRoot, resolvedRoot string, exclude []string) ([]walkedFile, bool, int, error) {
	var files []walkedFile
	var marker bool
	var skipped int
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
			// it is read and never imported.
			if strings.HasPrefix(name, ".") && !(rel == "" && name == localFilesMarker) {
				skipped++
				continue
			}
			target, err := filepath.EvalSymlinks(nextLexical)
			if err != nil {
				// The entry is there but its target is not, the usual case
				// for a link to a path that does not exist in this container.
				// A link that does resolve to somewhere outside still fails below.
				skipped++
				continue
			}
			target = filepath.Clean(target)
			if underAny(target, exclude) {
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
				if _, err := os.ReadFile(nextLexical); err == nil {
					marker = true
				}
				skipped++
				continue
			}
			if info.IsDir() {
				if err := walk(nextLexical, nextRel); err != nil {
					return err
				}
				continue
			}
			if !info.Mode().IsRegular() {
				skipped++
				continue
			}
			if !localTextName(name) {
				skipped++
				continue
			}
			files = append(files, walkedFile{name: name, rel: nextRel, lexical: nextLexical})
		}
		return nil
	}
	if err := walk(lexicalRoot, ""); err != nil {
		return nil, false, 0, err
	}
	return files, marker, skipped, nil
}

func localTextName(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".md", ".markdown", ".txt":
		return true
	}
	return false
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

// publishFile writes one file's row and offers its document. leftOut is a
// file whose kept text is not UTF-8: it gets no row and no document, and the
// caller counts it. An only entry (file.required) fails the sync instead.
func (k *localFilesKind) publishFile(ctx context.Context, file localPlanned, w RowWriter, docs DocumentWriter) (leftOut bool, err error) {
	base, err := k.resolveBase()
	if err != nil {
		return false, err
	}
	_, resolvedFeed, err := resolveFeed(base, file.feed)
	if err != nil {
		return false, err
	}
	roots, err := k.excludeRoots(file.feed, filepath.Join(base, file.feed))
	if err != nil {
		return false, err
	}
	if err := confirmLocal(file.lexical, file.feed, resolvedFeed, roots); err != nil {
		return false, k.readFailure(ctx, file, err)
	}
	body, size, sum, at, err := readLocalStable(file.lexical, k.maxBytes())
	if err != nil {
		return false, k.readFailure(ctx, file, err)
	}
	if err := confirmLocal(file.lexical, file.feed, resolvedFeed, roots); err != nil {
		return false, k.readFailure(ctx, file, err)
	}
	if !utf8.Valid(body) {
		if file.required {
			return false, k.readFailure(ctx, file, errLocalUTF8)
		}
		return true, nil
	}
	title := path.Base(file.rel)
	version := localFileVersion(sum, at, file.role, title)
	text := localFileText(file.feed, file.rel, file.role, at, body)
	if err := w.Write(map[string]any{
		"id": file.id, "feed": file.feed, "role": file.role, "relative_path": file.rel,
		"bytes": size, "modified_at": localInstant(at),
		"content_sha256": hex.EncodeToString(sum[:]), "derived": file.derived,
	}); err != nil {
		return false, err
	}
	if !docs.Want(file.target, file.id, version) {
		return false, nil
	}
	return false, docs.Put(ctx, file.target, Document{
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

// readLocalStable reads path until its size and modification time agree
// across the read. It hashes the whole file as a stream and keeps at most
// maxBytes of the body. When the file is longer, the kept part is cut back
// to the last complete character. The returned size is the file's full size.
func readLocalStable(path string, maxBytes int64) (body []byte, size int64, sum [32]byte, at time.Time, err error) {
	var last error
	for attempt := 0; attempt < localFilesReadAttempts; attempt++ {
		before, err := os.Stat(path)
		if err != nil {
			return nil, 0, [32]byte{}, time.Time{}, err
		}
		body, size, sum, err = readLocalCapped(path, maxBytes)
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
func readLocalCapped(path string, maxBytes int64) (kept []byte, size int64, sum [32]byte, err error) {
	f, err := os.Open(path)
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

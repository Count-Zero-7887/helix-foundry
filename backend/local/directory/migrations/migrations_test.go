package migrations

import (
	"strconv"
	"strings"
	"testing"
)

// The fork's Grok directory migration uses 09001 so it never shares
// upstream's next sequential number (6).
func TestForkGrokDirectoryMigrationName(t *testing.T) {
	entries, err := FS.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	const want = "09001_agent_grok.sql"
	var found bool
	for _, e := range entries {
		name := e.Name()
		if name == want {
			found = true
		}
		num, ok := migrationNumber(name)
		if !ok {
			continue
		}
		if num == 6 {
			t.Fatalf("embedded migration %s is numbered 6; the fork must not take upstream's next number", name)
		}
	}
	if !found {
		t.Fatalf("embedded files missing %s", want)
	}
}

func migrationNumber(name string) (int64, bool) {
	i := strings.IndexByte(name, '_')
	if i <= 0 {
		return 0, false
	}
	n, err := strconv.ParseInt(name[:i], 10, 64)
	if err != nil {
		return 0, false
	}
	return n, true
}

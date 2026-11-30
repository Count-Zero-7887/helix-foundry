package migrations

import (
	"strconv"
	"strings"
	"testing"
)

// The fork's Grok store migration sorts after release-0.1's newest
// (20261217000000) and before upstream's next (20261218000000).
func TestForkGrokStoreMigrationName(t *testing.T) {
	entries, err := FS.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	const want = "20261217000100_foundry_agent_grok.sql"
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
		if num > 20261217000100 && num < 20261218000000 {
			t.Fatalf("embedded migration %s has a number between the fork's Grok migration and upstream's next", name)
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

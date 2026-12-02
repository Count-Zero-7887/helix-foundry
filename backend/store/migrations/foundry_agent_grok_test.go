package migrations

import (
	"strconv"
	"strings"
	"testing"
)

// The fork migrations fit after release-0.1's newest (20261217000000)
// and before upstream's next (20261218000000).
func TestForkStoreMigrationNames(t *testing.T) {
	entries, err := FS.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	missing := map[string]bool{
		"20261217000100_foundry_agent_grok.sql":       true,
		"20261217000200_foundry_question_runtime.sql": true,
	}
	for _, e := range entries {
		name := e.Name()
		if missing[name] {
			delete(missing, name)
			continue
		}
		num, ok := migrationNumber(name)
		if !ok {
			continue
		}
		if num > 20261217000000 && num < 20261218000000 {
			t.Fatalf("unexpected fork migration %s between upstream versions", name)
		}
	}
	for name := range missing {
		t.Errorf("embedded files missing %s", name)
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

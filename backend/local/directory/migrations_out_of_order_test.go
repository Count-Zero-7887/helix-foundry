package directory_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
	"testing"

	_ "github.com/go-sql-driver/mysql"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"

	"github.com/helixdb/helix-foundry/backend/local/directory/migrations"
)

// Migration 5's Up creates foundry_local_rebuilds and inserts a row, so it
// cannot be applied twice against its own tables. After clearing its version
// row the test drops that table (its Down) so Up can apply it again. No
// newer directory migration is re-runnable without the same undo.
func TestDirectoryMigrationsAllowOutOfOrder(t *testing.T) {
	rootDSN := os.Getenv("HELIX_TEST_ROOT_DSN")
	if rootDSN == "" {
		t.Skip("awaiting test service: set HELIX_TEST_ROOT_DSN")
	}
	root, err := sql.Open("mysql", rootDSN)
	if err != nil {
		t.Fatalf("open root: %v", err)
	}
	defer root.Close()
	if err := root.Ping(); err != nil {
		t.Skipf("awaiting test service: no test DB (%v)", err)
	}

	const schema = "foundry_directory_out_of_order_test"
	for _, stmt := range []string{"DROP DATABASE IF EXISTS " + schema, "CREATE DATABASE " + schema} {
		if _, err := root.Exec(stmt); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	t.Cleanup(func() {
		_, _ = root.Exec("DROP DATABASE IF EXISTS " + schema)
	})

	db, err := sql.Open("mysql", rootDSN+schema+"?parseTime=true")
	if err != nil {
		t.Fatalf("open schema: %v", err)
	}
	defer db.Close()

	ctx := context.Background()
	p, err := migrations.Provider(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Up(ctx); err != nil {
		t.Fatalf("first up: %v", err)
	}

	if _, err := db.ExecContext(ctx, `DELETE FROM `+migrations.Table+` WHERE version_id=?`, 5); err != nil {
		t.Fatalf("clear version 5: %v", err)
	}
	// Migration 5 cannot re-run while its table still exists.
	if _, err := db.ExecContext(ctx, `DROP TABLE foundry_local_rebuilds`); err != nil {
		t.Fatalf("undo migration 5 tables: %v", err)
	}

	refused, err := providerWithoutOutOfOrder(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := refused.Up(ctx); err == nil {
		t.Fatal("expected Up without WithAllowOutofOrder to refuse a missing lower version")
	} else if !strings.Contains(err.Error(), "missing (out-of-order) migration") {
		t.Fatalf("refuse error %q, want it to name missing (out-of-order) migration", err)
	}

	p2, err := migrations.Provider(db)
	if err != nil {
		t.Fatal(err)
	}
	results, err := p2.Up(ctx)
	if err != nil {
		t.Fatalf("up with out-of-order: %v", err)
	}
	var applied5 bool
	for _, r := range results {
		if r.Source != nil && r.Source.Version == 5 {
			applied5 = true
		}
	}
	if !applied5 {
		t.Fatalf("Up did not apply migration 5; results=%v", results)
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+migrations.Table+` WHERE version_id=? AND is_applied=1`, 5).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("version 5 applied rows: %d", n)
	}
}

func providerWithoutOutOfOrder(db *sql.DB) (*goose.Provider, error) {
	store, err := database.NewStore(database.DialectMySQL, migrations.Table)
	if err != nil {
		return nil, fmt.Errorf("directory migrations: %w", err)
	}
	return goose.NewProvider("", db, migrations.FS, goose.WithStore(store), goose.WithAllowOutofOrder(false))
}

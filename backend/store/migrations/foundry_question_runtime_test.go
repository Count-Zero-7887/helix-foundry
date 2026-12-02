package migrations

import (
	"testing"

	"github.com/pressly/goose/v3"
	"github.com/stretchr/testify/require"
)

func TestFoundryQuestionRuntimeMigration(t *testing.T) {
	const version = 20261217000200
	db := isolatedTestDB(t)
	require.NoError(t, setup(db))
	require.NoError(t, goose.UpTo(db, ".", version-1))

	const oldInsert = `INSERT INTO foundry_questions
	(id, workspace_id, ontology_id, load_id, version_id, thread_id, question, status, max_usd_micros)
	VALUES (?, 'workspace', 'ontology', 'load', 'v2', 'thread', 'Which entries explain this?', 'queued', 500000)`
	_, err := db.Exec(oldInsert, "before")
	require.NoError(t, err)
	require.NoError(t, goose.UpTo(db, ".", version))
	_, err = db.Exec(oldInsert, "after")
	require.NoError(t, err)
	var existing int
	require.NoError(t, db.QueryRow(`SELECT COUNT(*) FROM foundry_questions WHERE ask_runtime='' AND status='queued'
		AND question='Which entries explain this?'`).Scan(&existing))
	require.Equal(t, 2, existing)
	_, err = db.Exec(`UPDATE foundry_questions SET ask_runtime='codex' WHERE id='after'`)
	require.NoError(t, err)
	require.NoError(t, goose.DownTo(db, ".", version-1))
	require.NoError(t, db.QueryRow(`SELECT COUNT(*) FROM foundry_questions`).Scan(&existing))
	require.Equal(t, 2, existing)
	require.NoError(t, goose.UpTo(db, ".", version))
}

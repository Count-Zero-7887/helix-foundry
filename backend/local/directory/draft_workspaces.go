package directory

import "context"

// CodexDraftWorkspaces lists live workspaces whose owner confirmed using their
// paired Codex account. A local helper is paired to the install, so the server
// determines which workspaces can supply its draft jobs on every request.
func (s *Store) CodexDraftWorkspaces(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT w.id FROM workspaces w JOIN foundry_local_agent_settings a ON w.id=a.workspace_id
WHERE a.codex_confirmed_at IS NOT NULL AND w.deleted_at IS NULL AND w.status NOT IN ('deleting','deleted')`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

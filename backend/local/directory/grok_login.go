package directory

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/helixdb/helix-foundry/backend/agent"
	"github.com/helixdb/helix-foundry/backend/pkg/id"
	"github.com/helixdb/helix-foundry/backend/store"
	"github.com/helixdb/helix-foundry/backend/store/model"
)

// Grok device sign-in (migrations/00006_agent_grok.sql). The helper runs
// `grok login --device-auth`; Foundry keeps the link and code only so the
// owner can see them, and never writes them to a log.

const grokLoginColumns = `id, host_id, workspace_id, status, verification_url, user_code, detail, expires_at`

func scanGrokLogin(row scanner) (agent.GrokLogin, error) {
	var l agent.GrokLogin
	var verification, code, detail sql.NullString
	err := row.Scan(&l.ID, &l.HostID, &l.WorkspaceID, &l.Status, &verification, &code, &detail, &l.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return agent.GrokLogin{}, store.ErrNotFound
	}
	if err != nil {
		return agent.GrokLogin{}, err
	}
	l.URL, l.UserCode, l.Detail = verification.String, code.String, detail.String
	return l, nil
}

// StartGrokLogin opens a device sign-in for hostID, which must be online and
// running Grok, and expires any sign-in that host already had open. The
// helper is told the new id on its next call and starts the CLI.
func (s *Store) StartGrokLogin(ctx context.Context, workspaceID, hostID string) (agent.GrokLogin, error) {
	h, err := s.AgentHost(ctx, hostID)
	switch {
	case err != nil:
		return agent.GrokLogin{}, err
	case h.RevokedAt != nil || !h.Online(time.Now()) || !containsRuntime(h.Runtimes, model.FoundryAgentRuntimeGrok):
		return agent.GrokLogin{}, agent.ErrGrokHostUnavailable
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	login := agent.GrokLogin{
		ID: id.New(), HostID: hostID, WorkspaceID: workspaceID, Status: agent.GrokLoginPending,
		ExpiresAt: now.Add(agent.GrokLoginTTL),
	}
	err = inTx(ctx, s.db, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `UPDATE foundry_local_agent_grok_logins SET status=?
WHERE host_id=? AND status IN (?, ?) AND expires_at > ?`,
			agent.GrokLoginExpired, hostID, agent.GrokLoginPending, agent.GrokLoginCode, now); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO foundry_local_agent_grok_logins
  (id, host_id, workspace_id, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			login.ID, login.HostID, login.WorkspaceID, login.Status, login.ExpiresAt, now)
		return err
	})
	return login, err
}

func containsRuntime(rs []model.FoundryAgentRuntime, want model.FoundryAgentRuntime) bool {
	for _, r := range rs {
		if r == want {
			return true
		}
	}
	return false
}

// ActiveGrokLogin is the workspace's newest device sign-in that hasn't
// expired, so Settings can show its code or how it ended.
func (s *Store) ActiveGrokLogin(ctx context.Context, workspaceID string) (agent.GrokLogin, bool, error) {
	l, err := scanGrokLogin(s.db.QueryRowContext(ctx, `SELECT `+grokLoginColumns+`
FROM foundry_local_agent_grok_logins WHERE workspace_id=? AND expires_at > ? AND status <> ?
ORDER BY created_at DESC, id DESC LIMIT 1`, workspaceID, time.Now().UTC(), agent.GrokLoginExpired))
	if errors.Is(err, store.ErrNotFound) {
		return agent.GrokLogin{}, false, nil
	}
	return l, err == nil, err
}

// PendingGrokLogin is a sign-in the helper hasn't printed a code for yet.
func (s *Store) PendingGrokLogin(ctx context.Context, hostID string) (agent.GrokLogin, bool, error) {
	l, err := scanGrokLogin(s.db.QueryRowContext(ctx, `SELECT `+grokLoginColumns+`
FROM foundry_local_agent_grok_logins WHERE host_id=? AND status=? AND expires_at > ?
ORDER BY created_at DESC, id DESC LIMIT 1`, hostID, agent.GrokLoginPending, time.Now().UTC()))
	if errors.Is(err, store.ErrNotFound) {
		return agent.GrokLogin{}, false, nil
	}
	return l, err == nil, err
}

// ReportGrokLogin records what the helper's CLI printed or how the sign-in
// ended. A code is stored only for the owner to read; an unknown, expired
// or finished sign-in is ErrNotFound.
func (s *Store) ReportGrokLogin(ctx context.Context, hostID string, up agent.GrokLoginUpdate) (agent.GrokLogin, error) {
	l, err := scanGrokLogin(s.db.QueryRowContext(ctx, `SELECT `+grokLoginColumns+`
FROM foundry_local_agent_grok_logins WHERE id=? AND host_id=?`, up.ID, hostID))
	if err != nil {
		return agent.GrokLogin{}, err
	}
	if !l.ExpiresAt.After(time.Now()) || l.Status == agent.GrokLoginExpired || l.Status == agent.GrokLoginSignedIn || l.Status == agent.GrokLoginFailed {
		return agent.GrokLogin{}, store.ErrNotFound
	}
	next := l.Status
	switch {
	case up.URL != "" || up.UserCode != "":
		if l.Status != agent.GrokLoginPending && l.Status != agent.GrokLoginCode {
			return agent.GrokLogin{}, store.ErrNotFound
		}
		if err := validDeviceCode(up.URL, up.UserCode); err != nil {
			return agent.GrokLogin{}, err
		}
		next = agent.GrokLoginCode
		l.URL, l.UserCode = up.URL, up.UserCode
	case up.Status == agent.GrokLoginSignedIn || up.Status == agent.GrokLoginFailed:
		next = up.Status
		l.Detail = oneLine(up.Detail, 200)
	default:
		return agent.GrokLogin{}, agent.ErrGrokLoginInvalid
	}
	res, err := s.db.ExecContext(ctx, `UPDATE foundry_local_agent_grok_logins
SET status=?, verification_url=?, user_code=?, detail=? WHERE id=? AND host_id=? AND status=?`,
		next, nullString(l.URL), nullString(l.UserCode), nullString(l.Detail), l.ID, hostID, l.Status)
	if err != nil {
		return agent.GrokLogin{}, err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		return agent.GrokLogin{}, store.ErrNotFound
	}
	l.Status = next
	return l, nil
}

func nullString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func validDeviceCode(rawURL, code string) error {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Host == "" || len(rawURL) > 512 {
		return agent.ErrGrokLoginInvalid
	}
	if len(code) < 4 || len(code) > 32 || !agent.PrintableASCII(code) || strings.Contains(code, " ") {
		return agent.ErrGrokLoginInvalid
	}
	return nil
}

func oneLine(s string, maxRunes int) string {
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	return string([]rune(s)[:maxRunes-1]) + "…"
}

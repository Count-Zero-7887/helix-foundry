-- +goose Up
-- The Assistant can run on the Grok CLI the owner signed in to. A
-- workspace remembers which Grok model its new threads use (empty is the
-- CLI's default). A device sign-in lives only until it expires: the helper
-- starts `grok login --device-auth`, and the owner sees the link and code.

ALTER TABLE foundry_local_agent_hosts
  MODIFY runtimes SET('claude_code', 'codex', 'grok') NOT NULL DEFAULT '';

ALTER TABLE foundry_local_agent_settings
  ADD COLUMN grok_model VARCHAR(64) NOT NULL DEFAULT '';

SET @drop_settings_runtime_chk = (
  SELECT COALESCE(
    CONCAT(
      'ALTER TABLE foundry_local_agent_settings ',
      GROUP_CONCAT(CONCAT('DROP CHECK `', REPLACE(constraint_name, '`', '``'), '`') SEPARATOR ', ')
    ),
    'SELECT 1'
  )
  FROM information_schema.table_constraints
  WHERE constraint_schema = DATABASE()
    AND table_name = 'foundry_local_agent_settings'
    AND constraint_type = 'CHECK'
    AND constraint_name LIKE 'foundry_local_agent_settings_runtime_ch%'
);
PREPARE drop_settings_runtime_chk FROM @drop_settings_runtime_chk;
EXECUTE drop_settings_runtime_chk;
DEALLOCATE PREPARE drop_settings_runtime_chk;

ALTER TABLE foundry_local_agent_settings
  ADD CONSTRAINT foundry_local_agent_settings_runtime_chk CHECK (runtime IN ('api', 'claude_code', 'codex', 'grok'));

CREATE TABLE foundry_local_agent_grok_logins (
  id               CHAR(26)     NOT NULL PRIMARY KEY,
  host_id          CHAR(26)     NOT NULL,
  workspace_id     CHAR(26)     NOT NULL,
  -- pending, code, signed_in, failed or expired.
  status           VARCHAR(16)  NOT NULL,
  verification_url VARCHAR(512) NULL,
  user_code        VARCHAR(32)  NULL,
  detail           VARCHAR(256) NULL,
  expires_at       DATETIME(6)  NOT NULL,
  created_at       DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  KEY foundry_local_agent_grok_logins_host (host_id, expires_at),
  KEY foundry_local_agent_grok_logins_workspace (workspace_id, expires_at)
);

-- +goose Down
DROP TABLE foundry_local_agent_grok_logins;
ALTER TABLE foundry_local_agent_settings DROP CHECK foundry_local_agent_settings_runtime_chk;
ALTER TABLE foundry_local_agent_settings DROP COLUMN grok_model;
ALTER TABLE foundry_local_agent_settings
  ADD CONSTRAINT foundry_local_agent_settings_runtime_chk CHECK (runtime IN ('api', 'claude_code', 'codex'));
ALTER TABLE foundry_local_agent_hosts
  MODIFY runtimes SET('claude_code', 'codex') NOT NULL DEFAULT '';

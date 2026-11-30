-- +goose Up
-- Founder's threads may run on the Grok CLI the owner signed in to
-- (runtime grok). A Vitess host names a CHECK by a prefix, so each is
-- dropped by that prefix and added again wide. Up can be run again.
-- Nothing here changes a row.

SET @drop_thread_runtime_chk = (
  SELECT COALESCE(
    CONCAT(
      'ALTER TABLE foundry_agent_threads ',
      GROUP_CONCAT(CONCAT('DROP CHECK `', REPLACE(constraint_name, '`', '``'), '`') SEPARATOR ', ')
    ),
    'SELECT 1'
  )
  FROM information_schema.table_constraints
  WHERE constraint_schema = DATABASE()
    AND table_name = 'foundry_agent_threads'
    AND constraint_type = 'CHECK'
    AND constraint_name LIKE 'foundry_agent_threads_runtime_ch%'
);
PREPARE drop_thread_runtime_chk FROM @drop_thread_runtime_chk;
EXECUTE drop_thread_runtime_chk;
DEALLOCATE PREPARE drop_thread_runtime_chk;

ALTER TABLE foundry_agent_threads
  ADD CONSTRAINT foundry_agent_threads_runtime_chk CHECK (runtime IN ('api', 'claude_code', 'codex', 'grok'));

SET @drop_turn_runtime_chk = (
  SELECT COALESCE(
    CONCAT(
      'ALTER TABLE foundry_agent_turns ',
      GROUP_CONCAT(CONCAT('DROP CHECK `', REPLACE(constraint_name, '`', '``'), '`') SEPARATOR ', ')
    ),
    'SELECT 1'
  )
  FROM information_schema.table_constraints
  WHERE constraint_schema = DATABASE()
    AND table_name = 'foundry_agent_turns'
    AND constraint_type = 'CHECK'
    AND constraint_name LIKE 'foundry_agent_turns_runtime_ch%'
);
PREPARE drop_turn_runtime_chk FROM @drop_turn_runtime_chk;
EXECUTE drop_turn_runtime_chk;
DEALLOCATE PREPARE drop_turn_runtime_chk;

ALTER TABLE foundry_agent_turns
  ADD CONSTRAINT foundry_agent_turns_runtime_chk CHECK (runtime IN ('api', 'claude_code', 'codex', 'grok'));

-- +goose Down
-- A row of runtime grok would fail a narrower check, and an older binary
-- never writes one, so the wide check stays.
SELECT 1;

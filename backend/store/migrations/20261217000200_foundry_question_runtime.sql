-- +goose Up
-- Existing questions and callers that omit the choice use the workspace
-- provider. Before rolling back to an older worker, finish or cancel
-- queued and running helper questions: an older worker ignores this field.
ALTER TABLE foundry_questions
  ADD COLUMN ask_runtime VARCHAR(16) NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE foundry_questions
  DROP COLUMN ask_runtime;

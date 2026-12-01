CREATE TABLE archive.mailbox (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    account_id text NOT NULL, account_key text NOT NULL, coverage jsonb, round bigint NOT NULL DEFAULT 1
);
CREATE TABLE archive.messages (
    message_key text PRIMARY KEY, account_key text NOT NULL, immutable_id text NOT NULL UNIQUE, parent_folder_id text NOT NULL,
    internet_message_id text, conversation_id text, subject text NOT NULL, sender text NOT NULL,
    recipients jsonb NOT NULL, sent_at timestamptz, received_at timestamptz NOT NULL,
    modified_at timestamptz, status text
      CHECK (status IN ('seen_in_selected_folders','not_seen_in_selected_folders')),
    first_seen timestamptz NOT NULL, last_seen timestamptz NOT NULL, absence_first_observed timestamptz,
    body_revision text NOT NULL, content_type text NOT NULL, rendering text NOT NULL
);
CREATE TABLE archive.bodies (
    message_key text REFERENCES archive.messages, body_revision text, content_type text CHECK (content_type IN ('html','text')),
    body text NOT NULL, unique_body text, first_seen timestamptz NOT NULL, PRIMARY KEY(message_key,body_revision,content_type)
);
CREATE TABLE archive.files (
    file_sha256 text PRIMARY KEY, file_path text NOT NULL UNIQUE, size bigint NOT NULL, first_saved timestamptz NOT NULL
);
CREATE TABLE archive.attachments (
    attachment_key text PRIMARY KEY, message_key text NOT NULL REFERENCES archive.messages, attachment_id text NOT NULL,
    name text NOT NULL, content_type text NOT NULL, size bigint NOT NULL, inline boolean NOT NULL,
    file_state text NOT NULL CHECK (file_state IN ('saved','pending','skipped','too_large','refused','failed')),
    file_sha256 text REFERENCES archive.files, file_path text,
    CHECK ((file_state = 'saved') = (file_sha256 IS NOT NULL AND file_path IS NOT NULL))
);
CREATE INDEX attachments_by_message ON archive.attachments(message_key);
CREATE TABLE archive.folder_state (
    folder_id text PRIMARY KEY, folder_name text NOT NULL, active boolean NOT NULL DEFAULT true,
    link text, baseline boolean NOT NULL DEFAULT true, round_done boolean NOT NULL DEFAULT false
);
CREATE TABLE archive.memberships (
    folder_id text REFERENCES archive.folder_state, immutable_id text, present boolean NOT NULL DEFAULT false,
    staged boolean, staged_at timestamptz, observed_at timestamptz, PRIMARY KEY(folder_id,immutable_id)
);
CREATE INDEX memberships_by_id ON archive.memberships(immutable_id);
CREATE TABLE archive.work (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('detail','list','pdf')),
    immutable_id text NOT NULL, attachment_id text NOT NULL DEFAULT '', link text NOT NULL DEFAULT '',
    state text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz, visited text[] NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX work_pending ON archive.work(kind,immutable_id,attachment_id,link) WHERE state='pending';
CREATE TABLE archive.classifications (
    immutable_id text PRIMARY KEY, eligible boolean NOT NULL, reason text NOT NULL, classified_at timestamptz NOT NULL
);
CREATE TABLE archive.status_changes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, message_key text NOT NULL REFERENCES archive.messages,
    previous text NOT NULL, status text NOT NULL, observed_at timestamptz NOT NULL, round bigint NOT NULL
);
CREATE TABLE archive.scans (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz, outcome text NOT NULL DEFAULT 'running', counts jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE archive.coverage_changes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, changed_at timestamptz NOT NULL DEFAULT now(),
    previous jsonb NOT NULL, current jsonb NOT NULL
);
CREATE TABLE archive.foundry_mail (
    message_key text PRIMARY KEY, subject text NOT NULL, sender text NOT NULL, received_at timestamptz NOT NULL,
    folders text NOT NULL, status text, last_seen timestamptz NOT NULL, absence_first_observed timestamptz,
    body_revision text NOT NULL, rendering text NOT NULL, pdfs text NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX foundry_mail_by_update ON archive.foundry_mail(updated_at,message_key);
GRANT USAGE ON SCHEMA archive TO foundry_reader,analytics_reader;
GRANT SELECT ON archive.foundry_mail TO foundry_reader;
GRANT SELECT ON archive.messages,archive.bodies,archive.attachments,archive.files TO analytics_reader;

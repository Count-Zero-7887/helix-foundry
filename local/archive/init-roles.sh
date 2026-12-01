#!/bin/sh
set -eu
# Executed by the official postgres entrypoint only on a fresh archive volume.
ARCHIVE_WRITER_PASSWORD=$(cat /run/secrets/archive-writer-password)
FOUNDRY_READER_PASSWORD=$(cat /run/secrets/foundry-reader-password)
ANALYTICS_READER_PASSWORD=$(cat /run/secrets/analytics-reader-password)
export ARCHIVE_WRITER_PASSWORD FOUNDRY_READER_PASSWORD ANALYTICS_READER_PASSWORD
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv writer ARCHIVE_WRITER_PASSWORD
\getenv foundry FOUNDRY_READER_PASSWORD
\getenv analytics ANALYTICS_READER_PASSWORD
CREATE ROLE archive_writer LOGIN PASSWORD :'writer';
CREATE ROLE foundry_reader LOGIN PASSWORD :'foundry';
CREATE ROLE analytics_reader LOGIN PASSWORD :'analytics';
CREATE SCHEMA archive AUTHORIZATION archive_writer;
SQL

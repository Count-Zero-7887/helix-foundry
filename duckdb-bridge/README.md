# DuckDB connector host reader

Run the bridge on the computer that owns the database. A Foundry **DuckDB** connection discovers the published SQL tables and reads their current rows at each sync. DuckDB executes the queries. The bridge sends JSON records directly to the Foundry sync worker.

## Publish a source

Keep the configuration and token in the operator's private configuration directory. A source name identifies one database. Each table name publishes one operator-written SELECT and the columns that uniquely identify a row. Use explicit fields and filters to limit what a workspace can read. The following example uses fictional property, department and period values. Replace them in the private configuration with the scope that Foundry should read.

```json
{
  "sources": {
    "finance": {
      "kind": "duckdb",
      "path": "/absolute/path/finance.duckdb",
      "tables": {
        "postings": {
          "sql": "SELECT posting_id, period_id, account, amount_cents FROM postings",
          "primary_key": ["posting_id"]
        }
      }
    },
    "sibyl": {
      "kind": "sibyl",
      "tables": {
        "example_budget_actuals": {
          "sql": "SELECT property_code, department_code, period_id, budget_cents, actual_cents FROM v_rollup_by_property_category WHERE property_code = 'EXAMPLE' AND period_id = '2099-04' AND department_code = 'DEMO'",
          "primary_key": ["property_code", "department_code", "period_id"]
        }
      }
    }
  }
}
```

- **Standalone DuckDB** opens an existing local database with DuckDB's `read_only=True` and external access disabled. Use an independent database that supports a read-only connection at sync time. A conflicting writer lock fails the sync.
- **Sibyl** sends guarded SQL to the running native Mac app through its owner-only Unix socket. Install or reference Sibyl's supported `sibyl_agent.app_client` package. The app owns the live database and must have agent control enabled. The optional `socket` property overrides the default path. The configuration above uses the standard app socket.
- Name stable key columns using plain SQL identifiers and choose non-null, unique scalar values. Keys may be composite. Use scalar columns for nested exact numeric fields. Exact top-level decimal values, integer cents, nulls and source IDs survive the HTTP transport.

## Run and connect

From this directory, prepare the Python environment. Sibyl-only configurations use the standard library and the official local client. A standalone source also needs the DuckDB package.

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export PYTHONPATH="$HOME/Dev/Sibyl-duckdb/tools/sibyl-agent"
# Load HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN into the environment from your private configuration.
.venv/bin/python bridge.py --config "$HOME/.config/helix/duckdb-sources.json"
```

The listener defaults to `127.0.0.1:8476`. Configure the local Foundry service with `HELIX_FOUNDRY_DUCKDB_BRIDGE_URL` and the same `HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN`. For a Docker Desktop install, use `http://host.docker.internal:8476` when the container can reach that loopback listener. Use a private TLS tunnel when crossing machines. Restart the local Foundry service after updating its environment. On **Data → Connections**, add **DuckDB**, enter the source alias, test discovery, select the published tables, and sync.

A sync sends back the ordered columns, types, nullability and primary key that Foundry discovered. The host verifies them against the data snapshot before sending rows. A changed schema returns HTTP 409 even for an empty table. Rediscover the table to accept its new schema. Standalone reads hold a read transaction and stream in batches. Sibyl's socket returns a schema receipt and up to 4,999 pages of 128 rows from one statement, subject to its 16 MiB response limit. If a projection exceeds either limit, the sync fails and the operator can narrow it by department or closed period. Duplicate keys, a disconnected socket, or a truncated response also fail the table read. The final record count is emitted only for a complete table. Foundry can publish the next successful full sync after the source recovers.

Run `.venv/bin/python -m unittest -v` here for the native database, protocol and socket paging tests.

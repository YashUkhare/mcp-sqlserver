# mcp-sqlserver

MCP Server for Microsoft SQL Server — read-only query access via SELECT only, across a whitelisted set of databases on one server.

## What it does

- Exposes six MCP tools: `list_databases`, `run_query`, `get_schema`, `describe_object`, `search_schema`, `nl_to_sql`
- Connects to one SQL Server host but can query any database in a configured allow-list — no restart to add read access to a new database, but nothing outside the list is reachable through this server
- Only `SELECT` and `WITH ... SELECT` (CTEs) are permitted
- Stored procedure execution (`EXEC` / `EXECUTE`) is **blocked**
- All destructive statements (UPDATE, INSERT, DELETE, DROP, TRUNCATE, ALTER, etc.) are **blocked**
- Queries that reference a database other than the one requested (e.g. `OtherDb.dbo.Table` in a `FROM`/`JOIN`) are **blocked** — the `database` argument is an enforced boundary, not just a routing hint
- Every tool returns structured output (`structuredContent`) alongside plain text, for clients that support it
- Every tool call — including rejected ones — is written to an append-only audit log
- Connection credentials are passed as CLI arguments — nothing is hardcoded

---

## Build

```bash
npm install
npm run build
# output: dist/index.js
```

---

## Configuration

All connection parameters are passed as `--args` in your MCP JSON config.
No config file to copy, no secrets in code.

### Multiple databases, one server

```json
{
  "mcpServers": {
    "mcp-main": {
      "command": "node",
      "args": [
        "/absolute/path/to/dist/index.js",
        "--server",    "192.168.1.10",
        "--databases", "Reporting,CRM,Inventory",
        "--user",      "ro_user",
        "--password",  "s3cr3t"
      ]
    }
  }
}
```

Every tool call must pass a `database` argument matching one of the names in `--databases`. Use `list_databases` to discover valid values without hardcoding them into a prompt.

### Multiple servers — separate entries

```json
{
  "mcpServers": {
    "mcp-reporting-server": {
      "command": "node",
      "args": [
        "/absolute/path/to/dist/index.js",
        "--server",    "192.168.1.10",
        "--databases", "Reporting,Archive",
        "--user",      "ro_user",
        "--password",  "s3cr3t"
      ]
    },
    "mcp-crm-server": {
      "command": "node",
      "args": [
        "/absolute/path/to/dist/index.js",
        "--server",    "192.168.1.20",
        "--databases", "CRM",
        "--user",      "ro_user2",
        "--password",  "s3cr3t2"
      ]
    }
  }
}
```

### All arguments

| Argument                      | Required | Default | Description                                          |
|-------------------------------|----------|---------|-------------------------------------------------------|
| `--server`                    | ✅       | —       | SQL Server host / IP / named instance                 |
| `--databases`                 | ✅       | —       | Comma-separated allow-list of database names          |
| `--user`                      | ✅       | —       | SQL login username                                    |
| `--password`                  | ✅       | —       | SQL login password                                    |
| `--port`                      | ❌       | `1433`  | TCP port                                               |
| `--encrypt`                   | ❌       | `false` | Enable TLS (`true` for Azure SQL)                      |
| `--trust-server-certificate`  | ❌       | `true`  | Accept self-signed certs (dev only)                    |
| `--audit-log`                 | ❌       | `logs/audit.log` next to the compiled server | Path to the audit log file |

**Important:** `--databases` is an application-level control, not a replacement for SQL permissions. The SQL login itself should also be restricted (via `GRANT`/database role membership) to only these databases. If the login has broader access and there's ever a bug in this server's checks, the login is the real backstop.

---

## Tools

| Tool              | Description                                                              |
|--------------------|---------------------------------------------------------------------------|
| `list_databases`  | List the allowed databases and whether each has a cached schema loaded  |
| `run_query`        | Execute a raw T-SQL SELECT query against one allowed database           |
| `get_schema`       | Return full or summarised schema (tables, views, columns, foreign keys, procedures, triggers) for one database |
| `describe_object`  | Describe a specific table, view, or stored procedure within one database |
| `search_schema`    | Search one database's cached schema by keyword (table/column/proc name) |
| `nl_to_sql`        | Convert a natural-language question to SQL and execute it against one database |

Every tool except `list_databases` requires a `database` argument, validated against `--databases` before any connection is opened.

---

## Security guardrails

The validator (`src/validator.ts`) enforces:

- **Allowed**: `SELECT`, `WITH ... SELECT` (CTEs) only
- **Blocked — SP execution**: `EXEC`, `EXECUTE`
- **Blocked — DML/DDL**: `UPDATE`, `INSERT`, `DELETE`, `DROP`, `TRUNCATE`, `CREATE`, `ALTER`
- **Blocked — permissions**: `GRANT`, `REVOKE`, `DENY`
- **Blocked — system**: `SHUTDOWN`, `XP_CMDSHELL`, all `XP_*` procs, `sp_configure`, `sp_executesql`
- **Blocked — external access**: `OPENROWSET`, `OPENDATASOURCE`, `BULK INSERT`
- **Blocked — dynamic SQL**: `EXEC('...')`, `EXECUTE('...')`
- **Blocked — multi-statement**: semicolon-separated batches
- **Blocked — cross-database references**: any `FROM`/`JOIN` target qualified with a database name other than the one passed to the tool call

### Known limitation of the cross-database check

The cross-database guard is a targeted regex, not a full T-SQL parser. It scans identifier chains immediately following `FROM`/`JOIN` keywords, which covers the realistic case of a query jumping to another database via 3- or 4-part naming. It will **not** catch every possible way SQL Server lets you reference another database — e.g. references inside subqueries nested in unusual positions, synonyms pointing at another database, or exotic identifier quoting. Treat it as a second layer, same as the `--databases` allow-list: real isolation still depends on the SQL login's own permissions being scoped correctly.

Stored procedures remain visible in schema introspection (`get_schema`, `describe_object`) for reference — only execution is blocked.

---

## Structured output

Every tool declares an `outputSchema` and returns `structuredContent` (typed data) alongside the plain-text JSON block, using the MCP SDK's `registerTool` API. Clients that support structured output can consume the typed data directly; clients that only read text content still get the same JSON they always did.

One tradeoff worth knowing: nested structures (a table's full column list, a stored procedure's parameters, etc.) are typed as `z.any()` in the output schema rather than fully mirrored field-by-field. This keeps the schema code from duplicating and drifting out of sync with the real types in `db.ts`, at the cost of structured-output clients only getting schema guarantees on the top-level shape, not deep inside each table/procedure object. If you need strict validation deeper than that, mirror `db.ts`'s interfaces into zod explicitly in `index.ts`.

---

## Audit logging

Every tool call is written as a JSON line to the audit log — **including rejected calls** (disallowed database, blocked SQL keyword, cross-database reference attempt), not just successful executions. Rejections are usually the more security-relevant record.

Each entry: `timestamp`, `tool`, `database`, `sql` (if applicable, truncated to 4000 chars), `success`, `rowCount`/`truncated` (on success), `durationMs`, `errorMessage` (on failure).

**Deliberately not logged: actual result row data.** Logging query results would duplicate potentially sensitive data into a plain file that doesn't inherit the source database's access controls. If you need that, it's a separate decision — don't bolt it onto this log without thinking through who can read the log file.

Default location: `logs/audit.log` next to the compiled `dist/index.js`, resolved from the file path rather than `process.cwd()` — the MCP client controls the working directory the server launches in, and it isn't guaranteed to be predictable or writable. Override with `--audit-log <path>`.

Audit writes are best-effort: a disk or permissions failure writing the log is caught and warned to stderr, and does not fail the tool call itself. If you need guaranteed audit durability (e.g. for compliance), this file-append approach isn't sufficient on its own — you'd want to ship these lines somewhere with delivery guarantees instead of trusting a local file.

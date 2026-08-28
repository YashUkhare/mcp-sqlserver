// =============================================================================
// config.ts — CLI Argument Parser
//
// All connection parameters are supplied at startup via command-line arguments.
// No credentials are hardcoded — configure everything in your MCP JSON config.
//
// Required arguments:
//   --server      SQL Server hostname or IP (e.g. localhost, 192.168.1.10,
//                 myserver.database.windows.net, localhost\\SQLEXPRESS)
//   --databases   Comma-separated allow-list of database names this server
//                 may connect to and query. Every tool call must pass a
//                 `database` argument that matches one of these — anything
//                 else is rejected before it reaches SQL Server.
//   --user        SQL login username
//   --password    SQL login password
//
// Optional arguments:
//   --port                       TCP port (default: 1433)
//   --encrypt                    Enable TLS encryption (default: false)
//   --trust-server-certificate   Accept self-signed certs (default: true)
//
// NOTE: The allow-list here is an application-level control. It is a second
// layer, not a replacement for SQL Server permissions — the SQL login itself
// should also be restricted to only these databases. If the login has wider
// access and this list ever has a bug, the login is the real backstop.
//
// MCP JSON config example — one server, three allowed databases:
// {
//   "mcpServers": {
//     "mcp-main": {
//       "command": "node",
//       "args": [
//         "/absolute/path/to/dist/index.js",
//         "--server",    "192.168.1.10",
//         "--databases", "Reporting,CRM,Inventory",
//         "--user",      "ro_user",
//         "--password",  "s3cr3t"
//       ]
//     }
//   }
// }
// =============================================================================

// =============================================================================

import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseArgs(): Record<string, string> {
  const result: Record<string, string> = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        result[key] = next;
        i++;
      } else {
        result[key] = "true"; // flag-style boolean arg
      }
    }
  }
  return result;
}

function requireArg(args: Record<string, string>, name: string): string {
  const val = args[name];
  if (val === undefined || val === "") {
    process.stderr.write(
      `[FATAL] Missing required argument: --${name}\n\n` +
      `Usage:\n` +
      `  node dist/index.js \\\n` +
      `    --server    <host>          \\\n` +
      `    --databases <db1,db2,...>   \\\n` +
      `    --user      <username>      \\\n` +
      `    --password  <password>      \\\n` +
      `    [--port <1433>]             \\\n` +
      `    [--encrypt <true|false>]    \\\n` +
      `    [--trust-server-certificate <true|false>]\n`
    );
    process.exit(1);
  }
  return val;
}

const ARGS = parseArgs();

function parseDatabasesArg(args: Record<string, string>): string[] {
  const raw = requireArg(args, "databases");
  const list = Array.from(
    new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    )
  );
  if (list.length === 0) {
    process.stderr.write(
      `[FATAL] --databases was provided but contained no valid database names.\n`
    );
    process.exit(1);
  }
  return list;
}

export const DB_CONFIG = {
  server:                 requireArg(ARGS, "server"),
  port:                   parseInt(ARGS["port"] ?? "1433", 10),
  user:                   requireArg(ARGS, "user"),
  password:               requireArg(ARGS, "password"),
  connectTimeoutMs:       30_000,
  queryTimeoutMs:         30_000,
  encrypt:                (ARGS["encrypt"]                  ?? "false") === "true",
  trustServerCertificate: (ARGS["trust-server-certificate"] ?? "true")  === "true",
};

// Allow-list of databases this server may connect to and query.
// Every tool call's `database` argument is validated against this list
// BEFORE any pool is opened or query is run.
export const ALLOWED_DATABASES: string[] = parseDatabasesArg(ARGS);

// =============================================================================
// Audit Log Path
//
// Every tool call is logged (tool name, database, SQL text, success/failure,
// row count, duration) — NOT result row data, since that would duplicate
// potentially sensitive query output into a file with its own separate
// access controls. Default location is resolved relative to the compiled
// server file, not process.cwd(), because the MCP client controls cwd and
// it isn't guaranteed to be predictable or writable.
// =============================================================================

export const AUDIT_LOG_PATH: string = ARGS["audit-log"]
  ? resolve(ARGS["audit-log"])
  : join(__dirname, "..", "logs", "audit.log");

// =============================================================================
// Schema Introspection Filters
// =============================================================================

// Leave empty to include ALL non-system schemas.
export const INCLUDED_SCHEMAS: string[] = [];

// Always excluded from introspection.
export const EXCLUDED_SCHEMAS: string[] = [
  "sys",
  "INFORMATION_SCHEMA",
  "guest",
  "db_owner",
  "db_accessadmin",
  "db_securityadmin",
  "db_ddladmin",
  "db_backupoperator",
  "db_datareader",
  "db_datawriter",
  "db_denydatareader",
  "db_denydatawriter",
];

// =============================================================================
// Query Execution Limits
// =============================================================================

export const MAX_ROWS_RETURNED: number = 500;

// =============================================================================
// Natural-Language Prompt Template
// Placeholders: {schema_summary}, {user_question}
// =============================================================================

export const NL_PROMPT_TEMPLATE = `\
You are a Microsoft SQL Server expert.  Given the database schema below,
translate the user's natural-language question into a safe, read-only
T-SQL SELECT query.

Rules:
- Only produce SELECT statements (or WITH ... SELECT for CTEs).
- Never produce EXEC, EXECUTE, DROP, DELETE, TRUNCATE, ALTER, UPDATE, INSERT, or any DDL/DML.
- Stored procedure execution is strictly prohibited — use SELECT queries only.
- Use fully qualified table names (schema.table).
- Return ONLY the raw SQL — no explanation, no markdown fences.

### DATABASE SCHEMA
{schema_summary}

### USER QUESTION
{user_question}

### SQL QUERY
`;

#!/usr/bin/env node
// =============================================================================
// index.ts — MCP Server for Microsoft SQL Server
//
// Transport  : stdio  (Claude Desktop / MCP-compatible clients)
// Protocol   : MCP via @modelcontextprotocol/sdk
//
// Usage:
//   node dist/index.js \
//     --server    <host>        \
//     --databases <db1,db2,...> \
//     --user      <username>    \
//     --password  <password>    \
//     [--port <1433>]           \
//     [--encrypt <true|false>]  \
//     [--trust-server-certificate <true|false>] \
//     [--audit-log <path>]
//
// Every tool below requires a `database` argument, validated against the
// --databases allow-list before any connection is opened or query runs.
// Use the `list_databases` tool to discover valid values.
//
// Every tool call is audit-logged (tool, database, SQL text, success/failure,
// row count, duration) to logs/audit.log next to this file, or to the path
// given via --audit-log. See audit.ts for exactly what is and isn't logged.
//
// Tools return both a text content block (JSON, for clients that only read
// text) and structuredContent (for clients that support the MCP structured
// output feature) — see each tool's outputSchema below.
//
// Claude Desktop config (~/.claude/claude_desktop_config.json):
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

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  getCachedSchema,
  schemaSummaryText,
  executeQuery,
  isDatabaseAllowed,
  listAllowedDatabases,
  searchSchema,
  type SchemaCache,
} from "./db.js";
import { validateQuery, validateDatabaseScope, buildNlPrompt } from "./validator.js";
import { ALLOWED_DATABASES } from "./config.js";
import { logAudit } from "./audit.js";

// ─────────────────────────────────────────────────────────────────────────────
// Server instance
// ─────────────────────────────────────────────────────────────────────────────

const server = new McpServer({
  name:    "mcp-sqlserver",
  version: "1.1.0",
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function textBlock(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorBlock(message: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: true, message }, null, 2) }],
    isError: true as const,
  };
}

// Returns both a text block (backward-compatible with clients that only
// read text content) and structuredContent (for clients that use the MCP
// structured-output feature to consume typed data directly).
function structuredBlock(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function autoExplain(sql: string): string {
  const up = sql.trim().toUpperCase();
  if (up.startsWith("SELECT")) return "Read-only SELECT query executed successfully.";
  if (up.startsWith("WITH"))   return "CTE-based read-only SELECT query executed successfully.";
  return "Query executed successfully.";
}

function checkDatabaseAllowed(database: string): string | null {
  if (!isDatabaseAllowed(database)) {
    return (
      `Database '${database}' is not in the configured allow-list. ` +
      `Allowed databases: ${ALLOWED_DATABASES.join(", ")}.`
    );
  }
  return null;
}

const databaseArgSchema = z.string().describe(
  `The target database name. Must be one of the allowed databases: ${ALLOWED_DATABASES.join(", ")}.`
);

function fuzzyLookup<T>(name: string, collection: Record<string, T>): T | undefined {
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(collection)) {
    if (key.toLowerCase() === lower) return val;
  }
  for (const [key, val] of Object.entries(collection)) {
    const parts = key.split(".", 2);
    if (parts.length === 2 && parts[1].toLowerCase() === lower) return val;
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared output-schema building blocks
//
// NOTE: nested structures (TableInfo, ProcInfo, TriggerInfo, etc. from db.ts)
// are typed as z.any() here rather than fully mirrored field-by-field. Fully
// mirroring them buys marginal validation value over what TypeScript already
// gives at the call site, for a lot of duplicated schema code that drifts
// from db.ts's real types over time. The tradeoff: structured-output clients
// get schema guarantees on the top-level shape (what fields exist, correct
// top-level types) but not on the deep internals of each table/procedure
// object. If you need strict validation deeper than that, mirror db.ts's
// interfaces into zod explicitly instead of using z.any() below.
// ─────────────────────────────────────────────────────────────────────────────

const queryResultShape = {
  columns: z.array(z.string()),
  rows: z.array(z.array(z.any())),
  rowCount: z.number(),
  truncated: z.boolean(),
};

// ─────────────────────────────────────────────────────────────────────────────
// Tool: run_query
// ─────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "run_query",
  {
    description:
      "Execute a read-only T-SQL SELECT query against one of the allowed SQL Server databases. " +
      "Only SELECT and WITH (CTE) statements are permitted. " +
      "Stored procedure execution (EXEC/EXECUTE) and all destructive statements " +
      "(DROP, DELETE, TRUNCATE, ALTER, UPDATE, INSERT, etc.) are strictly blocked. " +
      "The query must not reference any database other than the one passed in 'database'.",
    inputSchema: {
      database: databaseArgSchema,
      sql: z.string().describe("A read-only T-SQL SELECT or WITH...SELECT statement to execute."),
    },
    outputSchema: {
      tool: z.literal("run_query"),
      database: z.string(),
      executedSql: z.string(),
      explanation: z.string(),
      ...queryResultShape,
    },
  },
  async ({ database, sql }) => {
    const dbError = checkDatabaseAllowed(database);
    if (dbError) {
      await logAudit({ tool: "run_query", database, sql, success: false, durationMs: 0, errorMessage: dbError });
      return errorBlock(dbError);
    }

    sql = sql.trim();
    if (!sql) return errorBlock("'sql' argument is required and must not be empty.");

    const validation = validateQuery(sql);
    if (!validation.isSafe) {
      await logAudit({ tool: "run_query", database, sql, success: false, durationMs: 0, errorMessage: validation.reason });
      return errorBlock(validation.reason!);
    }

    const scopeCheck = validateDatabaseScope(sql, database);
    if (!scopeCheck.isSafe) {
      await logAudit({ tool: "run_query", database, sql, success: false, durationMs: 0, errorMessage: scopeCheck.reason });
      return errorBlock(scopeCheck.reason!);
    }

    const start = Date.now();
    try {
      const data = await executeQuery(database, sql);
      await logAudit({
        tool: "run_query",
        database,
        sql,
        success: true,
        rowCount: data.rowCount,
        truncated: data.truncated,
        durationMs: Date.now() - start,
      });
      return structuredBlock({
        tool:        "run_query",
        database,
        executedSql: sql,
        explanation: autoExplain(sql),
        ...data,
      });
    } catch (err) {
      await logAudit({
        tool: "run_query",
        database,
        sql,
        success: false,
        durationMs: Date.now() - start,
        errorMessage: String(err),
      });
      return errorBlock(`Query execution failed: ${String(err)}`);
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: get_schema
// ─────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "get_schema",
  {
    description:
      "Return the full cached schema for one of the allowed databases: tables, views, columns, " +
      "foreign keys, stored procedures (with parameters, for reference only — execution is not " +
      "permitted), and triggers. Pass reload=true to force a fresh introspection from the database.",
    inputSchema: {
      database: databaseArgSchema,
      reload: z.boolean().optional().default(false).describe("If true, reload the schema from the database."),
      format: z.enum(["full", "summary"]).optional().default("full").describe("'full' returns structured JSON; 'summary' returns a compact text view."),
    },
    outputSchema: {
      tool: z.literal("get_schema"),
      format: z.enum(["full", "summary"]),
      database: z.string().optional(),
      loadedAt: z.string(),
      // 'summary' format:
      schema: z.string().optional(),
      // 'full' format:
      tableCount: z.number().optional(),
      procedureCount: z.number().optional(),
      triggerCount: z.number().optional(),
      tables: z.array(z.any()).optional(),
      procedures: z.array(z.any()).optional(),
      triggers: z.array(z.any()).optional(),
    },
  },
  async ({ database, reload, format }) => {
    const dbError = checkDatabaseAllowed(database);
    if (dbError) return errorBlock(dbError);

    const start = Date.now();
    try {
      const cache = await getCachedSchema(database, reload);

      if (format === "summary") {
        await logAudit({ tool: "get_schema", database, success: true, durationMs: Date.now() - start });
        return structuredBlock({
          tool:     "get_schema",
          format:   "summary",
          schema:   schemaSummaryText(cache),
          loadedAt: cache.loadedAt,
        });
      }

      await logAudit({ tool: "get_schema", database, success: true, durationMs: Date.now() - start });
      return structuredBlock({
        tool:           "get_schema",
        format:         "full",
        database:       cache.database,
        loadedAt:       cache.loadedAt,
        tableCount:     Object.keys(cache.tables).length,
        procedureCount: Object.keys(cache.procedures).length,
        triggerCount:   cache.triggers.length,
        tables:         Object.values(cache.tables),
        procedures:     Object.values(cache.procedures),
        triggers:       cache.triggers,
      });
    } catch (err) {
      await logAudit({
        tool: "get_schema", database, success: false,
        durationMs: Date.now() - start, errorMessage: String(err),
      });
      return errorBlock(`Schema load failed: ${String(err)}`);
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: describe_object
// ─────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "describe_object",
  {
    description:
      "Describe a specific database object — a table, view, or stored procedure — within one " +
      "allowed database, including its columns/parameters, foreign keys, and any triggers " +
      "attached to it. Note: stored procedures are shown for reference only; execution is not permitted.",
    inputSchema: {
      database: databaseArgSchema,
      object_name: z.string().describe(
        "Fully qualified or bare object name, scoped to 'database'. Examples: 'dbo.Orders', 'Orders', 'dbo.usp_GetCustomer'."
      ),
    },
    outputSchema: {
      tool: z.literal("describe_object"),
      objectName: z.string(),
      table: z.any().optional(),
      procedure: z.any().optional(),
      triggers: z.array(z.any()).optional(),
      note: z.string().optional(),
    },
  },
  async ({ database, object_name }) => {
    const dbError = checkDatabaseAllowed(database);
    if (dbError) return errorBlock(dbError);

    const name = object_name.trim();
    if (!name) return errorBlock("'object_name' argument is required.");

    const start = Date.now();
    let cache: SchemaCache;
    try {
      cache = await getCachedSchema(database);
    } catch (err) {
      await logAudit({
        tool: "describe_object", database, success: false,
        durationMs: Date.now() - start, errorMessage: String(err),
      });
      return errorBlock(`Schema load failed: ${String(err)}`);
    }

    const matchTable = fuzzyLookup(name, cache.tables);
    const matchProc  = fuzzyLookup(name, cache.procedures);

    if (!matchTable && !matchProc) {
      const lower = name.toLowerCase();
      const relatedTriggers = cache.triggers.filter(
        (t) =>
          t.table.toLowerCase() === lower ||
          `${t.schema}.${t.table}`.toLowerCase() === lower
      );
      if (relatedTriggers.length === 0) {
        await logAudit({
          tool: "describe_object", database, success: false,
          durationMs: Date.now() - start, errorMessage: `Object '${name}' not found`,
        });
        return errorBlock(
          `Object '${name}' not found in the schema cache. Use get_schema to browse available objects.`
        );
      }
      await logAudit({ tool: "describe_object", database, success: true, durationMs: Date.now() - start });
      return structuredBlock({ tool: "describe_object", objectName: name, triggers: relatedTriggers });
    }

    const result: Record<string, unknown> = { tool: "describe_object", objectName: name };

    if (matchTable) {
      result.table = matchTable;
      const key = `${matchTable.schema}.${matchTable.name}`.toLowerCase();
      result.triggers = cache.triggers.filter(
        (t) => `${t.schema}.${t.table}`.toLowerCase() === key
      );
    }

    if (matchProc) {
      result.procedure = matchProc;
      result.note = "Stored procedure is visible for schema reference only. Execution via EXEC/EXECUTE is not permitted.";
    }

    await logAudit({ tool: "describe_object", database, success: true, durationMs: Date.now() - start });
    return structuredBlock(result);
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: nl_to_sql
// ─────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "nl_to_sql",
  {
    description:
      "Convert a natural-language question into a T-SQL SELECT query using one allowed database's " +
      "schema as context, then execute it. The generated SQL is validated before execution — only " +
      "read-only SELECT queries scoped to 'database' are allowed. Stored procedure execution is not permitted.",
    inputSchema: {
      database: databaseArgSchema,
      question: z.string().describe("A natural-language question about the data."),
      generated_sql: z.string().optional().describe(
        "Optional: If you already have a SQL statement from an LLM, pass it here to skip prompt generation and go straight to validation + execution."
      ),
    },
    outputSchema: {
      tool: z.literal("nl_to_sql"),
      database: z.string(),
      question: z.string(),
      // prompt_ready status:
      status: z.string().optional(),
      message: z.string().optional(),
      nlPrompt: z.string().optional(),
      // executed status:
      executedSql: z.string().optional(),
      explanation: z.string().optional(),
      columns: z.array(z.string()).optional(),
      rows: z.array(z.array(z.any())).optional(),
      rowCount: z.number().optional(),
      truncated: z.boolean().optional(),
    },
  },
  async ({ database, question, generated_sql }) => {
    const dbError = checkDatabaseAllowed(database);
    if (dbError) {
      await logAudit({ tool: "nl_to_sql", database, success: false, durationMs: 0, errorMessage: dbError });
      return errorBlock(dbError);
    }

    question = question.trim();
    if (!question) return errorBlock("'question' argument is required.");

    let cache: SchemaCache;
    try {
      cache = await getCachedSchema(database);
    } catch (err) {
      return errorBlock(`Schema load failed: ${String(err)}`);
    }

    const summary = schemaSummaryText(cache);

    // No SQL yet — return the prompt for the outer LLM. Not logged as a
    // query execution since no SQL has run against the database yet.
    if (!generated_sql?.trim()) {
      const prompt = buildNlPrompt(summary, question);
      return structuredBlock({
        tool:     "nl_to_sql",
        database,
        question,
        status:   "prompt_ready",
        message:  "Use the prompt below with an LLM to generate SQL, then call nl_to_sql again with the 'generated_sql' argument.",
        nlPrompt: prompt,
      });
    }

    const sql = generated_sql.trim();
    const validation = validateQuery(sql);
    if (!validation.isSafe) {
      await logAudit({ tool: "nl_to_sql", database, sql, success: false, durationMs: 0, errorMessage: validation.reason });
      return errorBlock(validation.reason!);
    }

    const scopeCheck = validateDatabaseScope(sql, database);
    if (!scopeCheck.isSafe) {
      await logAudit({ tool: "nl_to_sql", database, sql, success: false, durationMs: 0, errorMessage: scopeCheck.reason });
      return errorBlock(scopeCheck.reason!);
    }

    const start = Date.now();
    try {
      const data = await executeQuery(database, sql);
      await logAudit({
        tool: "nl_to_sql",
        database,
        sql,
        success: true,
        rowCount: data.rowCount,
        truncated: data.truncated,
        durationMs: Date.now() - start,
      });
      return structuredBlock({
        tool:        "nl_to_sql",
        database,
        question,
        executedSql: sql,
        explanation: autoExplain(sql),
        ...data,
      });
    } catch (err) {
      await logAudit({
        tool: "nl_to_sql",
        database,
        sql,
        success: false,
        durationMs: Date.now() - start,
        errorMessage: String(err),
      });
      return errorBlock(`Query execution failed: ${String(err)}`);
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: list_databases
// ─────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "list_databases",
  {
    description:
      "List the databases this server is allowed to query. Use this first to discover " +
      "valid values for the 'database' argument required by the other tools.",
    inputSchema: {},
    outputSchema: {
      tool: z.literal("list_databases"),
      databases: z.array(
        z.object({
          database: z.string(),
          schemaLoaded: z.boolean(),
          loadedAt: z.string().nullable(),
        })
      ),
    },
  },
  async () => {
    return structuredBlock({
      tool:      "list_databases",
      databases: listAllowedDatabases(),
    });
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: search_schema
// ─────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "search_schema",
  {
    description:
      "Search one allowed database's cached schema for tables, views, columns, or stored " +
      "procedures whose name contains the given keyword. Loads the schema first if not " +
      "already cached. Useful for finding relevant objects without reading the full schema dump.",
    inputSchema: {
      database: databaseArgSchema,
      keyword: z.string().describe("Substring to search for in object/column names (case-insensitive)."),
    },
    outputSchema: {
      tool: z.literal("search_schema"),
      database: z.string(),
      keyword: z.string(),
      matches: z.array(
        z.object({
          type: z.enum(["table", "view", "column", "procedure"]),
          object: z.string(),
        })
      ),
    },
  },
  async ({ database, keyword }) => {
    const dbError = checkDatabaseAllowed(database);
    if (dbError) return errorBlock(dbError);

    const kw = keyword.trim();
    if (!kw) return errorBlock("'keyword' argument is required and must not be empty.");

    const start = Date.now();
    try {
      const matches = await searchSchema(database, kw);
      await logAudit({ tool: "search_schema", database, success: true, durationMs: Date.now() - start });
      return structuredBlock({
        tool:     "search_schema",
        database,
        keyword:  kw,
        matches,
      });
    } catch (err) {
      await logAudit({
        tool: "search_schema", database, success: false,
        durationMs: Date.now() - start, errorMessage: String(err),
      });
      return errorBlock(`Schema search failed: ${String(err)}`);
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // All logging must go to stderr — stdout is reserved for MCP JSON-RPC
  process.stderr.write("[INFO] mcp-sqlserver started. Waiting for messages on stdin...\n");
}

main().catch((err) => {
  process.stderr.write(`[FATAL] ${err}\n`);
  process.exit(1);
});

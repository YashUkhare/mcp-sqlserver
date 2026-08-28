// =============================================================================
// audit.ts — Append-only audit log for tool invocations
//
// Logs WHO CALLED WHAT, not the data that came back: tool name, database,
// the SQL text that ran, success/failure, row count, duration. Deliberately
// excludes actual result rows — logging query results would duplicate
// potentially sensitive data into a plain file that doesn't inherit the
// database's own access controls.
//
// Failure to write an audit entry must never break the tool call itself —
// logging errors degrade to a stderr warning instead of throwing.
// =============================================================================

import { appendFile, mkdir } from "fs/promises";
import { dirname } from "path";
import { AUDIT_LOG_PATH } from "./config.js";

export interface AuditEntry {
  timestamp: string;
  tool: string;
  database?: string;
  sql?: string;
  success: boolean;
  rowCount?: number;
  truncated?: boolean;
  durationMs: number;
  errorMessage?: string;
}

// Cap logged SQL text length — a pathological query string shouldn't be able
// to blow up the audit log file.
const MAX_SQL_LOG_LENGTH = 4000;

let _dirEnsured = false;

async function ensureDir(): Promise<void> {
  if (_dirEnsured) return;
  try {
    await mkdir(dirname(AUDIT_LOG_PATH), { recursive: true });
  } catch {
    // If this fails, the appendFile below will fail too and we'll warn there.
  }
  _dirEnsured = true;
}

export async function logAudit(entry: Omit<AuditEntry, "timestamp">): Promise<void> {
  try {
    await ensureDir();
    const record: AuditEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
      sql: entry.sql ? entry.sql.slice(0, MAX_SQL_LOG_LENGTH) : undefined,
    };
    await appendFile(AUDIT_LOG_PATH, JSON.stringify(record) + "\n", "utf8");
  } catch (err) {
    // Audit logging is best-effort. A permissions issue or full disk on the
    // log file must not take down query execution — surface it on stderr
    // (which is safe, since stdout is reserved for MCP JSON-RPC) and move on.
    process.stderr.write(`[WARN] audit log write failed: ${String(err)}\n`);
  }
}

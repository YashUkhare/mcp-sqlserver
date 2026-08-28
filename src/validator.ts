// =============================================================================
// validator.ts — SQL Safety Guard
// Parses and inspects every query before it reaches the database.
// =============================================================================

import { NL_PROMPT_TEMPLATE } from "./config.js";

// ---------------------------------------------------------------------------
// Tokens that are ALWAYS forbidden — matched as whole words
// ---------------------------------------------------------------------------
const FORBIDDEN_PATTERNS: RegExp[] = [
  // ── Stored procedure execution — blocked ─────────────────────────────────
  /\bEXEC\b/i,
  /\bEXECUTE\b/i,

  // ── Destructive / DDL / DML ───────────────────────────────────────────────
  /\bDROP\b/i,
  /\bTRUNCATE\b/i,
  /\bDELETE\b/i,
  /\bINSERT\b/i,
  /\bUPDATE\b/i,
  /\bCREATE\b/i,
  /\bALTER\b/i,
  /\bGRANT\b/i,
  /\bREVOKE\b/i,
  /\bDENY\b/i,

  // ── Dangerous system calls ────────────────────────────────────────────────
  /\bSHUTDOWN\b/i,
  /\bXP_CMDSHELL\b/i,
  /\bXP_\w+/i,                        // all extended stored procs
  /\bsp_configure\b/i,
  /\bsp_executesql\b/i,               // dynamic SQL injection vector

  // ── Dynamic SQL execution patterns (belt-and-suspenders) ─────────────────
  /\bEXEC\s*\(\s*['"]/i,              // EXEC('...') dynamic SQL
  /\bEXECUTE\s*\(\s*['"]/i,

  // ── External data access ──────────────────────────────────────────────────
  /\bOPENROWSET\b/i,
  /\bOPENDATASOURCE\b/i,
  /\bBULK\s+INSERT\b/i,
  /\bWRITETEXT\b/i,
  /\bUPDATETEXT\b/i,
];

// Only SELECT and CTEs (WITH ... SELECT) are permitted.
const ALLOWED_PREFIX_RE = /^\s*(SELECT|WITH)\b/i;

// Comment patterns
const BLOCK_COMMENT_RE  = /\/\*[\s\S]*?\*\//g;
const INLINE_COMMENT_RE = /--[^\n]*/g;

// ---------------------------------------------------------------------------

export interface ValidationResult {
  isSafe: boolean;
  reason?: string;
}

export function validateQuery(sql: string): ValidationResult {
  if (!sql || !sql.trim()) {
    return { isSafe: false, reason: "Empty query." };
  }

  // 1. Strip comments before pattern matching
  const clean = stripComments(sql);

  // 2. Check forbidden keywords
  for (const pattern of FORBIDDEN_PATTERNS) {
    const m = clean.match(pattern);
    if (m) {
      return {
        isSafe: false,
        reason: `Forbidden keyword detected: '${m[0].trim()}'. Only read-only SELECT queries are allowed. Stored procedure execution is not permitted.`,
      };
    }
  }

  // 3. Must start with an allowed statement type
  if (!ALLOWED_PREFIX_RE.test(clean)) {
    const firstWord = (clean.trim().split(/\s+/)[0] ?? "<empty>").toUpperCase();
    return {
      isSafe: false,
      reason: `Statement type '${firstWord}' is not permitted. Only SELECT and WITH (CTE) are allowed. Stored procedures cannot be executed.`,
    };
  }

  // 4. Semicolon batching — allow a single trailing semicolon, block multiple statements
  const statements = clean.split(";").map((s) => s.trim()).filter(Boolean);
  if (statements.length > 1) {
    return {
      isSafe: false,
      reason: "Multiple SQL statements in one call are not allowed.",
    };
  }

  return { isSafe: true };
}

function stripComments(sql: string): string {
  return sql
    .replace(BLOCK_COMMENT_RE, " ")
    .replace(INLINE_COMMENT_RE, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Cross-database scope guard
//
// SQL Server allows fully-qualified references like `OtherDb.dbo.Table` or
// `[Other Db].dbo.Table` inside an ordinary SELECT — no USE, no EXEC needed.
// The per-call `database` argument means nothing if a query can just name a
// different database directly. This is a pattern-match, not a full T-SQL
// parser: it catches bare and bracket-quoted 3/4-part identifiers, which
// covers the realistic cases, but is not exhaustive against every identifier
// quoting form SQL Server accepts.
// ---------------------------------------------------------------------------

// Each identifier part may be bare or [bracket-quoted].
const IDENT = `(?:\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_@#$]*)`;

// An identifier chain of 2, 3, or 4 dotted parts, e.g.:
//   schema.object                       (2-part, same-db — not our concern)
//   db.schema.object                    (3-part — the case we care about)
//   server.db.schema.object             (4-part)
const IDENT_CHAIN = `${IDENT}(?:\\s*\\.\\s*${IDENT}){1,3}`;

// Only scan identifier chains that immediately follow FROM or JOIN — that's
// where table *sources* appear. We deliberately do NOT scan the whole query,
// because a plain schema.table.column reference (e.g. in a SELECT list) has
// the same dot-count shape as db.schema.object and would false-positive.
const FROM_JOIN_TARGET_RE = new RegExp(
  `\\b(?:FROM|JOIN)\\s+(${IDENT_CHAIN})`,
  "gi"
);

function stripBrackets(ident: string): string {
  return ident.startsWith("[") && ident.endsWith("]") ? ident.slice(1, -1) : ident;
}

export function validateDatabaseScope(sql: string, database: string): ValidationResult {
  const clean = stripComments(sql);
  const targetLower = database.toLowerCase();

  let match: RegExpExecArray | null;
  FROM_JOIN_TARGET_RE.lastIndex = 0;
  while ((match = FROM_JOIN_TARGET_RE.exec(clean)) !== null) {
    const parts = match[1].split(".").map((p) => stripBrackets(p.trim()));

    // 2-part (schema.object) — same database, nothing to check.
    if (parts.length < 3) continue;

    // 3-part (db.schema.object) => db is parts[0].
    // 4-part (server.db.schema.object) => db is parts[1].
    const dbName = parts.length === 3 ? parts[0] : parts[1];

    if (dbName.toLowerCase() !== targetLower) {
      return {
        isSafe: false,
        reason:
          `Query references database '${dbName}' in a FROM/JOIN clause, but this ` +
          `call is scoped to '${database}'. Cross-database references are not ` +
          `permitted — call the tool again with the correct 'database' argument, ` +
          `or split into separate queries.`,
      };
    }
  }

  return { isSafe: true };
}

export function buildNlPrompt(schemaSummary: string, userQuestion: string): string {
  return NL_PROMPT_TEMPLATE
    .replace("{schema_summary}", schemaSummary)
    .replace("{user_question}", userQuestion);
}

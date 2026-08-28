// =============================================================================
// db.ts — SQL Server Connection, Schema Cache & Query Execution
// =============================================================================

import sql from "mssql";
import {
  ALLOWED_DATABASES,
  DB_CONFIG,
  EXCLUDED_SCHEMAS,
  INCLUDED_SCHEMAS,
  MAX_ROWS_RETURNED,
} from "./config.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  position: number;
  maxLength?: number;
  precision?: number;
  scale?: number;
}

export interface FkInfo {
  fkName: string;
  column: string;
  referencedSchema: string;
  referencedTable: string;
  referencedColumn: string;
}

export interface TableInfo {
  schema: string;
  name: string;
  type: "BASE TABLE" | "VIEW";
  columns: ColumnInfo[];
  foreignKeys: FkInfo[];
}

export interface ProcParam {
  name: string;
  type: string;
  isOutput: boolean;
  maxLength: number;
}

export interface ProcInfo {
  schema: string;
  name: string;
  createDate: string;
  modifyDate: string;
  parameters: ProcParam[];
}

export interface TriggerInfo {
  schema: string;
  table: string;
  name: string;
  disabled: boolean;
  createDate: string;
  modifyDate: string;
}

export interface SchemaCache {
  tables: Record<string, TableInfo>;
  procedures: Record<string, ProcInfo>;
  triggers: TriggerInfo[];
  loadedAt: string;
  database: string;
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// mssql pool config
// ─────────────────────────────────────────────────────────────────────────────

export class DatabaseNotAllowedError extends Error {
  constructor(database: string) {
    super(
      `Database '${database}' is not in the configured allow-list. ` +
      `Allowed databases: ${ALLOWED_DATABASES.join(", ")}.`
    );
    this.name = "DatabaseNotAllowedError";
  }
}

export function isDatabaseAllowed(database: string): boolean {
  const lower = database.toLowerCase();
  return ALLOWED_DATABASES.some((d) => d.toLowerCase() === lower);
}

// Case-normalized: always resolves to the exact casing from ALLOWED_DATABASES
// so pool/cache map keys stay consistent regardless of how the caller cased it.
function resolveAllowedDatabase(database: string): string {
  const lower = database.toLowerCase();
  const match = ALLOWED_DATABASES.find((d) => d.toLowerCase() === lower);
  if (!match) throw new DatabaseNotAllowedError(database);
  return match;
}

function buildPoolConfig(database: string): sql.config {
  return {
    server: DB_CONFIG.server,
    port: DB_CONFIG.port,
    database,
    user: DB_CONFIG.user,
    password: DB_CONFIG.password,
    connectionTimeout: DB_CONFIG.connectTimeoutMs,
    requestTimeout: DB_CONFIG.queryTimeoutMs,
    options: {
      encrypt: DB_CONFIG.encrypt,
      trustServerCertificate: DB_CONFIG.trustServerCertificate,
    },
    pool: {
      max: 5,
      min: 0,
      idleTimeoutMillis: 30_000,
    },
  };
}

// One pool per database, opened lazily on first use — not all upfront.
const _pools = new Map<string, sql.ConnectionPool>();

async function getPool(database: string): Promise<sql.ConnectionPool> {
  const db = resolveAllowedDatabase(database);

  const existing = _pools.get(db);
  if (existing && existing.connected) return existing;

  const pool = await new sql.ConnectionPool(buildPoolConfig(db)).connect();
  _pools.set(db, pool);
  return pool;
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema filter helpers
// ─────────────────────────────────────────────────────────────────────────────

function schemaFilterWhere(tableAlias = "t"): string {
  const parts: string[] = [];

  if (EXCLUDED_SCHEMAS.length > 0) {
    const list = EXCLUDED_SCHEMAS.map(esc).join(", ");
    parts.push(`${tableAlias}.TABLE_SCHEMA NOT IN (${list})`);
  }
  if (INCLUDED_SCHEMAS.length > 0) {
    const list = INCLUDED_SCHEMAS.map(esc).join(", ");
    parts.push(`${tableAlias}.TABLE_SCHEMA IN (${list})`);
  }

  return parts.length > 0 ? `WHERE ${parts.join(" AND ")}` : "";
}

function exclList(): string {
  return EXCLUDED_SCHEMAS.map(esc).join(", ") || "''";
}

function esc(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema introspection queries (identical to Python originals)
// ─────────────────────────────────────────────────────────────────────────────

const TABLE_QUERY = `
SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE
FROM INFORMATION_SCHEMA.TABLES t
{where}
ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME
`;

const COLUMN_QUERY = `
SELECT
    c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE,
    c.CHARACTER_MAXIMUM_LENGTH, c.NUMERIC_PRECISION, c.NUMERIC_SCALE,
    c.IS_NULLABLE, c.COLUMN_DEFAULT, c.ORDINAL_POSITION
FROM INFORMATION_SCHEMA.COLUMNS c
INNER JOIN INFORMATION_SCHEMA.TABLES t
    ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
{where}
ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION
`;

const PROC_QUERY = `
SELECT s.name AS SCHEMA_NAME, p.name AS PROC_NAME,
       p.create_date, p.modify_date
FROM sys.procedures p
INNER JOIN sys.schemas s ON p.schema_id = s.schema_id
WHERE s.name NOT IN ({excl})
ORDER BY s.name, p.name
`;

const PROC_PARAM_QUERY = `
SELECT
    s.name AS SCHEMA_NAME, o.name AS PROC_NAME, p.name AS PARAM_NAME,
    t.name AS DATA_TYPE, p.max_length, p.is_output, p.parameter_id
FROM sys.parameters p
INNER JOIN sys.objects o ON p.object_id = o.object_id
INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
INNER JOIN sys.types   t ON p.user_type_id = t.user_type_id
WHERE o.type = 'P' AND s.name NOT IN ({excl})
ORDER BY s.name, o.name, p.parameter_id
`;

const FK_QUERY = `
SELECT
    s.name  AS SCHEMA_NAME,
    t.name  AS TABLE_NAME,
    fk.name AS FK_NAME,
    c.name  AS COLUMN_NAME,
    rs.name AS REF_SCHEMA_NAME,
    rt.name AS REF_TABLE_NAME,
    rc.name AS REF_COLUMN_NAME
FROM sys.foreign_keys fk
INNER JOIN sys.foreign_key_columns fkc
    ON fkc.constraint_object_id = fk.object_id
INNER JOIN sys.tables  t  ON fkc.parent_object_id = t.object_id
INNER JOIN sys.schemas s  ON t.schema_id = s.schema_id
INNER JOIN sys.columns c  ON fkc.parent_object_id = c.object_id AND fkc.parent_column_id = c.column_id
INNER JOIN sys.tables  rt ON fkc.referenced_object_id = rt.object_id
INNER JOIN sys.schemas rs ON rt.schema_id = rs.schema_id
INNER JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id
WHERE s.name NOT IN ({excl})
ORDER BY s.name, t.name, fk.name
`;

const TRIGGER_QUERY = `
SELECT
    s.name AS SCHEMA_NAME,
    OBJECT_NAME(tr.parent_id) AS TABLE_NAME,
    tr.name AS TRIGGER_NAME,
    tr.is_disabled, tr.create_date, tr.modify_date
FROM sys.triggers tr
INNER JOIN sys.tables  tbl ON tr.parent_id = tbl.object_id
INNER JOIN sys.schemas s   ON tbl.schema_id = s.schema_id
WHERE tr.is_ms_shipped = 0 AND s.name NOT IN ({excl})
ORDER BY s.name, TABLE_NAME, tr.name
`;

// ─────────────────────────────────────────────────────────────────────────────
// loadSchema
// ─────────────────────────────────────────────────────────────────────────────

export async function loadSchema(database: string): Promise<SchemaCache> {
  const pool  = await getPool(database);
  const where = schemaFilterWhere("t");
  const excl  = exclList();

  // 1. Tables
  const tableRes = await pool.request().query(TABLE_QUERY.replace("{where}", where));
  const tables: Record<string, TableInfo> = {};
  for (const row of tableRes.recordset) {
    const key = `${row.TABLE_SCHEMA}.${row.TABLE_NAME}`;
    tables[key] = {
      schema:      row.TABLE_SCHEMA,
      name:        row.TABLE_NAME,
      type:        row.TABLE_TYPE,
      columns:     [],
      foreignKeys: [],
    };
  }

  // 2. Columns
  const colRes = await pool.request().query(COLUMN_QUERY.replace("{where}", where));
  for (const row of colRes.recordset) {
    const key = `${row.TABLE_SCHEMA}.${row.TABLE_NAME}`;
    if (!tables[key]) continue;
    const col: ColumnInfo = {
      name:     row.COLUMN_NAME,
      type:     row.DATA_TYPE,
      nullable: row.IS_NULLABLE === "YES",
      default:  row.COLUMN_DEFAULT ?? null,
      position: row.ORDINAL_POSITION,
    };
    if (row.CHARACTER_MAXIMUM_LENGTH != null) col.maxLength  = row.CHARACTER_MAXIMUM_LENGTH;
    if (row.NUMERIC_PRECISION        != null) col.precision  = row.NUMERIC_PRECISION;
    if (row.NUMERIC_SCALE            != null) col.scale      = row.NUMERIC_SCALE;
    tables[key].columns.push(col);
  }

  // 3. Foreign keys
  const fkRes = await pool.request().query(FK_QUERY.replace("{excl}", excl));
  for (const row of fkRes.recordset) {
    const key = `${row.SCHEMA_NAME}.${row.TABLE_NAME}`;
    if (!tables[key]) continue;
    tables[key].foreignKeys.push({
      fkName:            row.FK_NAME,
      column:            row.COLUMN_NAME,
      referencedSchema:  row.REF_SCHEMA_NAME,
      referencedTable:   row.REF_TABLE_NAME,
      referencedColumn:  row.REF_COLUMN_NAME,
    });
  }

  // 4. Stored procedures
  const procRes = await pool.request().query(PROC_QUERY.replace("{excl}", excl));
  const procedures: Record<string, ProcInfo> = {};
  for (const row of procRes.recordset) {
    const key = `${row.SCHEMA_NAME}.${row.PROC_NAME}`;
    procedures[key] = {
      schema:      row.SCHEMA_NAME,
      name:        row.PROC_NAME,
      createDate:  String(row.create_date),
      modifyDate:  String(row.modify_date),
      parameters:  [],
    };
  }

  const paramRes = await pool.request().query(PROC_PARAM_QUERY.replace("{excl}", excl));
  for (const row of paramRes.recordset) {
    const key = `${row.SCHEMA_NAME}.${row.PROC_NAME}`;
    if (!procedures[key]) continue;
    procedures[key].parameters.push({
      name:      row.PARAM_NAME,
      type:      row.DATA_TYPE,
      isOutput:  Boolean(row.is_output),
      maxLength: row.max_length,
    });
  }

  // 5. Triggers
  const trigRes = await pool.request().query(TRIGGER_QUERY.replace("{excl}", excl));
  const triggers: TriggerInfo[] = trigRes.recordset.map((row) => ({
    schema:     row.SCHEMA_NAME,
    table:      row.TABLE_NAME,
    name:       row.TRIGGER_NAME,
    disabled:   Boolean(row.is_disabled),
    createDate: String(row.create_date),
    modifyDate: String(row.modify_date),
  }));

  return {
    tables,
    procedures,
    triggers,
    loadedAt: new Date().toISOString(),
    database,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema cache
// ─────────────────────────────────────────────────────────────────────────────

const _schemaCache = new Map<string, SchemaCache>();
const _loadingPromises = new Map<string, Promise<SchemaCache>>();

export async function getCachedSchema(
  database: string,
  forceReload = false
): Promise<SchemaCache> {
  const db = resolveAllowedDatabase(database);

  const cached = _schemaCache.get(db);
  if (cached && !forceReload) return cached;

  // Prevent concurrent loads of the same database's schema
  const inFlight = _loadingPromises.get(db);
  if (inFlight) return inFlight;

  const promise = loadSchema(db).then((c) => {
    _schemaCache.set(db, c);
    _loadingPromises.delete(db);
    return c;
  });
  _loadingPromises.set(db, promise);
  return promise;
}

// ─────────────────────────────────────────────────────────────────────────────
// listAllowedDatabases — discovery tool backing
// ─────────────────────────────────────────────────────────────────────────────

export interface DatabaseListEntry {
  database: string;
  schemaLoaded: boolean;
  loadedAt: string | null;
}

export function listAllowedDatabases(): DatabaseListEntry[] {
  return ALLOWED_DATABASES.map((db) => {
    const cached = _schemaCache.get(db);
    return {
      database: db,
      schemaLoaded: cached !== undefined,
      loadedAt: cached?.loadedAt ?? null,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// searchSchema — keyword search over a loaded database's cached schema
// ─────────────────────────────────────────────────────────────────────────────

export interface SchemaSearchMatch {
  type: "table" | "view" | "column" | "procedure";
  object: string; // e.g. "dbo.Orders" or "dbo.Orders.CustomerID"
}

export async function searchSchema(
  database: string,
  keyword: string
): Promise<SchemaSearchMatch[]> {
  const cache = await getCachedSchema(database);
  const needle = keyword.toLowerCase();
  const matches: SchemaSearchMatch[] = [];

  for (const [key, tbl] of Object.entries(cache.tables)) {
    if (key.toLowerCase().includes(needle)) {
      matches.push({ type: tbl.type === "VIEW" ? "view" : "table", object: key });
    }
    for (const col of tbl.columns) {
      if (col.name.toLowerCase().includes(needle)) {
        matches.push({ type: "column", object: `${key}.${col.name}` });
      }
    }
  }

  for (const key of Object.keys(cache.procedures)) {
    if (key.toLowerCase().includes(needle)) {
      matches.push({ type: "procedure", object: key });
    }
  }

  return matches;
}

// ─────────────────────────────────────────────────────────────────────────────
// schemaSummaryText — LLM-friendly compact representation
// ─────────────────────────────────────────────────────────────────────────────

export function schemaSummaryText(cache: SchemaCache): string {
  const lines: string[] = [`Database: ${cache.database}`, ""];

  lines.push("=== TABLES & VIEWS ===");
  for (const [key, tbl] of Object.entries(cache.tables).sort()) {
    const tag = tbl.type === "VIEW" ? "VIEW" : "TABLE";
    lines.push(`\n[${tag}] ${key}`);
    for (const col of tbl.columns) {
      const nullTag = col.nullable ? "NULL" : "NOT NULL";
      lines.push(`  - ${col.name} ${col.type.toUpperCase()} ${nullTag}`);
    }
  }

  const procEntries = Object.entries(cache.procedures).sort();
  if (procEntries.length > 0) {
    lines.push("\n=== STORED PROCEDURES ===");
    for (const [key, proc] of procEntries) {
      const params = proc.parameters
        .map((p) => `${p.name} ${p.type}${p.isOutput ? " OUTPUT" : ""}`)
        .join(", ");
      lines.push(`  ${key}(${params})`);
    }
  }

  if (cache.triggers.length > 0) {
    lines.push("\n=== TRIGGERS ===");
    for (const tr of cache.triggers) {
      const status = tr.disabled ? "DISABLED" : "ENABLED";
      lines.push(`  ${tr.schema}.${tr.name} ON ${tr.table} [${status}]`);
    }
  }

  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// executeQuery
// ─────────────────────────────────────────────────────────────────────────────

export async function executeQuery(database: string, sqlText: string): Promise<QueryResult> {
  const pool = await getPool(database);
  const req  = pool.request();
  const res  = await req.query(sqlText);

  // EXEC statements may return rowsAffected but no recordset
  if (!res.recordset || res.recordset.columns == null) {
    return {
      columns:  [],
      rows:     [],
      rowCount: res.rowsAffected[0] ?? 0,
      truncated: false,
    };
  }

  const columns = Object.keys(res.recordset.columns);
  const allRows = res.recordset as Record<string, unknown>[];
  const truncated = allRows.length > MAX_ROWS_RETURNED;
  const rows = allRows
    .slice(0, MAX_ROWS_RETURNED)
    .map((row) => columns.map((col) => serializeValue(row[col])));

  return {
    columns,
    rows,
    rowCount: rows.length,
    truncated,
  };
}

function serializeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "string")
    return v;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

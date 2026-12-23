import { expect } from "vitest";
import type { MigrationDb } from "./migration-test-harness";
import { psqlQuery } from "./migration-test-harness";

export const ISOLATION_TABLES = ["VkWatchCredential", "VkWatchCommunity", "MediaAsset"] as const;
export type IsolationTable = (typeof ISOLATION_TABLES)[number];

export type TableSchemaSignature = {
  columns: Array<{
    name: string;
    dataType: string;
    nullable: boolean;
    default: string | null;
    ordinal: number;
  }>;
  primaryKey: string[];
  foreignKeys: Array<{
    name: string;
    columns: string[];
    referencedTable: string;
    referencedColumns: string[];
    onDelete: string;
    onUpdate: string;
  }>;
  uniqueConstraints: Array<{
    name: string;
    columns: string[];
  }>;
  indexes: Array<{
    name: string;
    unique: boolean;
    definition: string;
  }>;
};

export type IsolationPersistenceSnapshot = {
  rows: Record<IsolationTable, string>;
  schema: Record<IsolationTable, TableSchemaSignature>;
};

function captureTableRows(db: MigrationDb, table: IsolationTable): string {
  const raw = psqlQuery(
    db,
    `
SELECT COALESCE(
  json_agg(row ORDER BY (row->>'id'))::text,
  '[]'
)
FROM (
  SELECT row_to_json(t) AS row
  FROM "${table}" AS t
) AS s;
`,
  );
  return raw;
}

function captureTableSchema(db: MigrationDb, table: IsolationTable): TableSchemaSignature {
  const columnsRaw = psqlQuery(
    db,
    `
SELECT string_agg(
  column_name || E'\\t' || data_type || E'\\t' || is_nullable || E'\\t' || COALESCE(column_default, '') || E'\\t' || ordinal_position::text,
  E'\\n' ORDER BY ordinal_position
)
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = '${table}';
`,
  );
  const columns = columnsRaw
    ? columnsRaw.split("\n").map((line) => {
        const [name, dataType, nullable, defaultVal, ordinal] = line.split("\t");
        return {
          name,
          dataType,
          nullable: nullable === "YES",
          default: defaultVal || null,
          ordinal: Number(ordinal),
        };
      })
    : [];

  const pkRaw = psqlQuery(
    db,
    `
SELECT string_agg(kcu.column_name, ',' ORDER BY kcu.ordinal_position)
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
WHERE tc.table_schema = 'public' AND tc.table_name = '${table}' AND tc.constraint_type = 'PRIMARY KEY';
`,
  );
  const primaryKey = pkRaw ? pkRaw.split(",") : [];

  const fkBlock = psqlQuery(
    db,
    `
SELECT string_agg(line, E'\\n' ORDER BY line)
FROM (
  SELECT
    tc.constraint_name || E'\\t' ||
    string_agg(kcu.column_name, ',' ORDER BY kcu.ordinal_position) || E'\\t' ||
    ccu.table_name || E'\\t' ||
    string_agg(ccu.column_name, ',' ORDER BY kcu.ordinal_position) || E'\\t' ||
    rc.delete_rule || E'\\t' ||
    rc.update_rule AS line
  FROM information_schema.table_constraints tc
  JOIN information_schema.key_column_usage kcu
    ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
  JOIN information_schema.constraint_column_usage ccu
    ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
  JOIN information_schema.referential_constraints rc
    ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema
  WHERE tc.table_schema = 'public' AND tc.table_name = '${table}' AND tc.constraint_type = 'FOREIGN KEY'
  GROUP BY tc.constraint_name, ccu.table_name, rc.delete_rule, rc.update_rule
) AS fk;
`,
  );
  const foreignKeys = fkBlock
    ? fkBlock.split("\n").map((line) => {
        const [name, columns, referencedTable, referencedColumns, onDelete, onUpdate] = line.split("\t");
        return {
          name,
          columns: columns.split(","),
          referencedTable,
          referencedColumns: referencedColumns.split(","),
          onDelete,
          onUpdate,
        };
      })
    : [];

  const uniqueRaw = psqlQuery(
    db,
    `
SELECT string_agg(line, E'\\n' ORDER BY line)
FROM (
  SELECT
    tc.constraint_name || E'\\t' ||
    string_agg(kcu.column_name, ',' ORDER BY kcu.ordinal_position) AS line
  FROM information_schema.table_constraints tc
  JOIN information_schema.key_column_usage kcu
    ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
  WHERE tc.table_schema = 'public' AND tc.table_name = '${table}' AND tc.constraint_type = 'UNIQUE'
  GROUP BY tc.constraint_name
) AS u;
`,
  );
  const uniqueConstraints = uniqueRaw
    ? uniqueRaw.split("\n").map((line) => {
        const [name, columns] = line.split("\t");
        return { name, columns: columns.split(",") };
      })
    : [];

  const indexRaw = psqlQuery(
    db,
    `
SELECT string_agg(
  indexname || E'\\t' || indexdef,
  E'\\n' ORDER BY indexname
)
FROM pg_indexes
WHERE schemaname = 'public' AND tablename = '${table}';
`,
  );
  const indexes = indexRaw
    ? indexRaw.split("\n").map((line) => {
        const tabIdx = line.indexOf("\t");
        const name = line.slice(0, tabIdx);
        const definition = line.slice(tabIdx + 1);
        const unique = definition.toUpperCase().includes("CREATE UNIQUE INDEX");
        return { name, unique, definition };
      })
    : [];

  return { columns, primaryKey, foreignKeys, uniqueConstraints, indexes };
}

export function captureIsolationPersistence(db: MigrationDb): IsolationPersistenceSnapshot {
  const rows = {} as Record<IsolationTable, string>;
  const schema = {} as Record<IsolationTable, TableSchemaSignature>;
  for (const table of ISOLATION_TABLES) {
    rows[table] = captureTableRows(db, table);
    schema[table] = captureTableSchema(db, table);
  }
  return { rows, schema };
}

export function assertIsolationPersistenceUnchanged(
  before: IsolationPersistenceSnapshot,
  after: IsolationPersistenceSnapshot,
) {
  for (const table of ISOLATION_TABLES) {
    expect(after.rows[table]).toBe(before.rows[table]);
    expect(after.schema[table]).toEqual(before.schema[table]);
    for (const column of after.schema[table].columns) {
      expect(column.name).not.toBe("projectId");
    }
  }
}

export function assertDatabaseResponsive(db: MigrationDb) {
  expect(psqlQuery(db, "SELECT 1")).toBe("1");
}
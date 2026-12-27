import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { config } from "./config";

export const pool = new Pool({ connectionString: config.databaseUrl, max: 30 });

export async function migrate(): Promise<void> {
  const file = path.resolve(__dirname, "../../migrations/001_initial.sql");
  const sql = await readFile(file, "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query(
      "INSERT INTO backend_schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING",
      ["001_initial"],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  return pool.query<T>(sql, values);
}

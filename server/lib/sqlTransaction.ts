import { pool } from "../db.js";

/** The part of a node-postgres client the services here use. */
export interface SqlClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: any[]; rowCount: number | null }>;
}

export const sqlPool = pool as unknown as SqlClient & {
  connect(): Promise<SqlClient & { release(error?: Error): void }>;
};

/** Runs work in one transaction; any throw rolls everything back. */
export async function inTransaction<T>(
  work: (client: SqlClient) => Promise<T>,
): Promise<T> {
  const client = await sqlPool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      broken = rollbackError as Error;
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

import { DrizzleQueryError } from 'drizzle-orm';
import { D1PreparedQuery, drizzle } from 'drizzle-orm/d1';

// Drizzle wraps a failed query in an error that spells out the SQL and every bound value, which Void would log and
// the MCP endpoint would answer with. Rethrow D1's own error, as a raw query does. `queryWithCache` is internal, hence the cast.
const query = D1PreparedQuery.prototype as unknown as { queryWithCache: (this: unknown, ...args: unknown[]) => Promise<unknown> };
const { queryWithCache } = query;
query.queryWithCache = async function (...args) {
  try {
    return await queryWithCache.apply(this, args);
  } catch (err) {
    throw err instanceof DrizzleQueryError ? err.cause : err;
  }
};

/**
 * Drizzle on the bare binding, so reads reach the primary as raw queries do. D1 refuses BEGIN: write atomically with `batch`.
 * A query in `batch` must not return two columns of the same name, nor a column named by a number such as sql`1`:
 * Drizzle rebuilds batch rows from object keys, and JavaScript puts numeric keys first.
 */
export const orm = (db: D1Database): Omit<ReturnType<typeof drizzle>, 'transaction'> => drizzle(db);

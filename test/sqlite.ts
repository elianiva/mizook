import type { DatabaseSync } from "node:sqlite";
import type { SqlDriver } from "../src/sql.ts";

export const driverOf = (db: DatabaseSync): SqlDriver => ({
  all: <T>(query: string, ...params: unknown[]) =>
    db.prepare(query).all(...(params as never[])) as T[],
});

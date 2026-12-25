import type { DatabaseSync } from "node:sqlite";
import type { SqlDriver } from "@mizook/memory";

export const driverOf = (db: DatabaseSync): SqlDriver => {
  const all = <T>(query: string, ...params: unknown[]) =>
    db.prepare(query).all(...(params as never[])) as T[];
  return {
    all,
    transaction: async (f) => {
      db.exec("BEGIN");
      try {
        const result = await f({ all });
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
};

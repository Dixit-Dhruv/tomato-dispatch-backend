import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { pool } from "./db.ts";

const migrationPath = fileURLToPath(new URL("./migrations/001_initial.sql", import.meta.url));
const migration = await readFile(migrationPath, "utf8");

try {
  await pool.query(migration);
  console.log("Database migrations applied.");
} finally {
  await pool.end();
}

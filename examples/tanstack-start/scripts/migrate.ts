// Setup step 2: the migration creates better-auth's tables, the organization
// plugin's, support's and activity's one `activityEvent` table.
import { getMigrations } from "better-auth/db/migration";
import { auth } from "../src/lib/auth.ts";

const { runMigrations, toBeCreated, toBeAdded } = await getMigrations(auth.options);
await runMigrations();
console.log(
  `migrated: ${toBeCreated.length} tables created, ${toBeAdded.length} altered`,
);

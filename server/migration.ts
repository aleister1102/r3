import type { Database } from "bun:sqlite";
import { link, mkdtemp, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ARTIFACT_ANCHOR_SCHEMA } from "./artifact-anchor-schema.ts";
import { ATTACHMENT_SCHEMA } from "./artifact-attachments.ts";
import { upgradeArtifactComments } from "./artifact-comments.ts";
import { ARTIFACT_SCHEMA_VERSION, PROJECT_REMOTE_SCHEMA } from "./artifact-schema.ts";
import { ARTIFACT_SEARCH_SCHEMA } from "./artifact-search-schema.ts";
import { installArtifactUsage } from "./artifact-usage-schema.ts";
import { CLIENT_AUTH_SCHEMA } from "./client-auth.ts";
import { renameConversations } from "./conversation-migration.ts";
import { HTML_PREVIEW_SCHEMA } from "./html-preview.ts";
import { nowIso } from "./ids.ts";
import { ONBOARDING_SCHEMA } from "./onboarding.ts";
import { renameThreads } from "./thread-migration.ts";
import { WORKER_SCHEMA } from "./worker-records.ts";

export interface ArtifactMigrationOptions {
  // Must be a new file in an owner-only directory supplied by store bootstrap.
  backupPath: string;
  clock?: () => string;
}

export interface ArtifactMigrationResult {
  migrated: boolean;
  artifactCount: number;
  backupPath: string | null;
}

function dataVersion(db: Database): number {
  return db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
}

// Newer SQLite refuses VACUUM INTO an existing file, even an empty one, so the
// backup is written into a private staging directory (mode 0700, so the
// contents are never exposed under a looser umask), synced, then hard-linked to
// its final name. link() fails with EEXIST rather than replacing a prior
// backup, and the final name only ever appears with complete 0600 contents.
async function writePrivateBackup(db: Database, backupPath: string): Promise<void> {
  const directory = dirname(backupPath);
  const staging = await mkdtemp(join(directory, `.${basename(backupPath)}.`));
  try {
    const staged = join(staging, "backup.sqlite");
    db.query("VACUUM main INTO ?").run(staged);
    const file = await open(staged, "r+");
    try {
      await file.chmod(0o600);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(staged, backupPath);
    const dir = await open(directory, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// Startup owns this connection exclusively until the promise resolves. The
// upgrade transaction is private to startup. A failure or process crash rolls
// back schema and data; a private backup retains the previous database.
export async function upgradeArtifactStore(
  db: Database,
  options: ArtifactMigrationOptions,
): Promise<ArtifactMigrationResult> {
  if (db.inTransaction)
    throw new Error("Migration needs exclusive ownership of the database connection");
  const schemaVersion = db
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get()!.user_version;
  if (schemaVersion > ARTIFACT_SCHEMA_VERSION)
    throw new Error("This artifact store requires a newer r3 binary");
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);
  if (
    schemaVersion === ARTIFACT_SCHEMA_VERSION &&
    tables.includes("artifacts") &&
    !tables.includes("reviews")
  ) {
    return {
      migrated: false,
      artifactCount: db.query<{ n: number }, []>("SELECT count(*) AS n FROM artifacts").get()!.n,
      backupPath: null,
    };
  }
  if (tables.includes("reviews"))
    throw new Error("Upgrade live-review stores with r3 1.5.0 before opening them here");
  if (
    ![
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
    ].includes(schemaVersion) ||
    !tables.includes("artifacts")
  )
    throw new Error("Unrecognized store schema; migration did not modify it");
  db.exec("PRAGMA foreign_keys = ON");
  const beforeBackup = dataVersion(db);
  await writePrivateBackup(db, options.backupPath);
  db.exec("PRAGMA foreign_keys = OFF");
  // Table renames must rewrite child REFERENCES clauses; some SQLite builds
  // (including Bun's on Darwin) default to the legacy behavior that leaves
  // them pointing at the old name.
  const legacyAlter = db
    .query<{ legacy_alter_table: number }, []>("PRAGMA legacy_alter_table")
    .get()!.legacy_alter_table;
  db.exec("PRAGMA legacy_alter_table = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    if (dataVersion(db) !== beforeBackup)
      throw new Error(
        "Artifact store changed while backing up; retry migration after stopping its writer",
      );
    renameConversations(db);
    renameThreads(db);
    upgradeArtifactComments(db, (options.clock ?? nowIso)());
    if (schemaVersion === 1) {
      db.exec(`UPDATE artifacts SET legacy_json = json_set(COALESCE(legacy_json, '{}'), '$.retiredOverview', summary) WHERE summary IS NOT NULL;
        ALTER TABLE artifacts DROP COLUMN summary;`);
    }
    // Version 23 named cache locations per file; content digests replaced them.
    if (schemaVersion === 23) db.exec("ALTER TABLE version_files DROP COLUMN resource_seq");
    db.exec(HTML_PREVIEW_SCHEMA);
    // Templates prepared before the current source deferral are rebuilt at startup.
    db.exec("DELETE FROM html_previews");
    db.exec(ONBOARDING_SCHEMA);
    db.exec(PROJECT_REMOTE_SCHEMA);
    db.exec("DROP TABLE IF EXISTS artifact_id_state");
    // Legacy notification routes are disposable; users establish fresh subscriptions.
    db.exec("DROP TABLE IF EXISTS artifact_listeners; DROP TABLE IF EXISTS local_agent_targets");
    db.exec(CLIENT_AUTH_SCHEMA);
    db.exec(WORKER_SCHEMA);
    if (
      !db
        .query<{ name: string }, []>("PRAGMA table_info(worker_registrations)")
        .all()
        .some((column) => column.name === "principal")
    ) {
      // Earlier records did not retain the credential that authorized them.
      // Never guess ownership when upgrading to durable subscriptions.
      db.exec(
        "ALTER TABLE worker_registrations ADD COLUMN principal TEXT NOT NULL DEFAULT ''; UPDATE worker_registrations SET state='retired'",
      );
    }
    // Older edits erased sent_at, so a null stamp cannot prove no delivery.
    // Prefer an extra future status notification over silently dropping one.
    if (schemaVersion < 5)
      db.exec(`ALTER TABLE threads ADD COLUMN ever_delivered INTEGER NOT NULL DEFAULT 0
      CHECK (ever_delivered IN (0, 1));
      UPDATE threads SET ever_delivered = 1;`);
    if (schemaVersion < 6)
      db.exec(`ALTER TABLE artifacts ADD COLUMN discussion_revision INTEGER NOT NULL DEFAULT 0
      CHECK (discussion_revision >= 0);`);
    // Rebuild constrained target tables without changing their native evidence.
    // The connection is private during migration and references are checked below.
    for (const table of ["threads", "comments", "thread_placements"]) {
      const schema = db
        .query<{ sql: string }, [string]>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table)!.sql;
      const next = schema.replaceAll("'source', 'rendered'", "'source', 'rendered', 'media'");
      if (next === schema || schema.includes("'media'")) continue;
      const objects = db
        .query<{ name: string; type: string; sql: string }, [string]>(
          "SELECT name, type, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL",
        )
        .all(table);
      // SQLite quotes the name after ALTER TABLE RENAME. Both fresh and renamed
      // historical schemas must build a new table before replacing the original.
      db.exec(
        next.replace(
          new RegExp(`^CREATE TABLE "?${table}"?\\s*\\(`),
          `CREATE TABLE ${table}_media_upgrade (`,
        ),
      );
      db.exec(`INSERT INTO ${table}_media_upgrade SELECT * FROM ${table}`);
      for (const object of objects) {
        if (object.type === "trigger")
          db.exec(`DROP TRIGGER "${object.name.replaceAll('"', '""')}"`);
      }
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE ${table}_media_upgrade RENAME TO ${table}`);
      for (const object of objects) db.exec(object.sql);
    }
    if (
      tables.includes("message_attachments") &&
      !db
        .query<{ name: string }, []>("PRAGMA table_info(message_attachments)")
        .all()
        .some((column) => column.name === "purpose")
    ) {
      db.exec(
        "ALTER TABLE message_attachments ADD COLUMN purpose TEXT NOT NULL DEFAULT 'message' CHECK (purpose IN ('message', 'target'))",
      );
      db.exec("DROP TRIGGER IF EXISTS immutable_message_attachment");
    }
    db.exec(ATTACHMENT_SCHEMA);
    db.exec(ARTIFACT_ANCHOR_SCHEMA);
    db.exec(ARTIFACT_SEARCH_SCHEMA);
    installArtifactUsage(db, (options.clock ?? nowIso)());
    if (db.query("PRAGMA foreign_key_check").all().length)
      throw new Error("Migrated references failed the foreign-key check");
    const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok")
      throw new Error("Migrated store failed the integrity check");
    db.exec(`PRAGMA user_version = ${ARTIFACT_SCHEMA_VERSION}`);
    db.exec("COMMIT");
    return {
      migrated: true,
      artifactCount: db.query<{ n: number }, []>("SELECT count(*) AS n FROM artifacts").get()!.n,
      backupPath: options.backupPath,
    };
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec(`PRAGMA legacy_alter_table = ${legacyAlter}`);
    db.exec("PRAGMA foreign_keys = ON");
  }
}

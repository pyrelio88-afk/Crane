/**
 * iter-1203「群聊并入项目」: rooms stop being their own sidebar concept and become project sessions with members.
 *
 * The room engine (rooms.ts) keeps driving them — a project session with members IS a room record whose `projectId`
 * names a project — so the transcript (`rooms/<id>.jsonl`), members, `memberCompute` overrides, discussion, seal and
 * the 回收区 (`rooms-trash/`) stay exactly where they were. The migration only files each room under a project:
 *  - a room whose `projectId` names an existing project keeps it;
 *  - every other room (none, or a deleted project) goes into one default project 「群聊（已迁移）」
 *    (id `proj-rooms-migrated`, its directory `<home>/workspaces/rooms-migrated`, created only when needed).
 * Before a meta file is first changed its original bytes are copied to `rooms-backup-iter1203/<rooms|rooms-trash>/`
 * (never overwritten), and `state/rooms-into-projects.json` records what was done (written before the first change,
 * so an interrupted run still knows it created the default project — BX-R06). `rollbackRoomsIntoProjects` undoes only
 * what the migration wrote (`projectId` / `migratedFrom`); a meta unchanged since then goes back byte for byte (BX-R07).
 * Running the migration again changes nothing that is already filed (idempotent); a room filed nowhere later (an old
 * client's POST /api/rooms) is filed on the next start. BX-R09: a room it filed once, or one whose project was deleted
 * (`unfiledFrom`, written by Rooms.unfileProject), is not filed again, and once the user deleted the default project it
 * made, it is not made again — rooms that would go there stay in 「最近」.
 * A meta that is unreadable, not an object, or named like no room id (a sync-conflict copy) is skipped (BX-R05/S06).
 * Rolling back (`crane rooms rollback-migration`) also writes `state/rooms-migration-off.json`, so later starts no
 * longer migrate; `crane rooms migrate` removes that mark and files the rooms again. CRANE_NO_ROOM_MIGRATION=1 still
 * turns the startup migration off as before.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { ProjectStore } from "./projects.ts";

export const MIGRATED_PROJECT_ID = "proj-rooms-migrated";
export const MIGRATED_PROJECT_NAME = "群聊（已迁移）";
const DIRS = ["rooms", "rooms-trash"] as const;

/** `done: false` while a run is under way (written before its first change); a record without it is a finished run. */
interface MigrationRecord { version: 1; at: number; projectCreated: boolean; done?: boolean; moved: Array<{ dir: string; id: string; from?: string }> }
interface MigrationResult { moved: number; projectId?: string; backupDir: string }

const markerPath = (home: string) => join(home, "state", "rooms-into-projects.json");
const backupRoot = (home: string) => join(home, "rooms-backup-iter1203");
const offPath = (home: string) => join(home, "state", "rooms-migration-off.json");
const migratedDir = (home: string) => join(home, "workspaces", "rooms-migrated");
const writeRecord = (home: string, record: MigrationRecord) => { mkdirSync(join(home, "state"), { recursive: true }); writeJsonAtomic(markerPath(home), record); };

/** True when the startup migration must not run: after a rollback (its mark file) or with CRANE_NO_ROOM_MIGRATION=1. */
export function roomMigrationDisabled(home: string): boolean {
  return process.env.CRANE_NO_ROOM_MIGRATION === "1" || existsSync(offPath(home));
}

function readRecord(home: string): MigrationRecord | undefined {
  try { return JSON.parse(readFileSync(markerPath(home), "utf8")) as MigrationRecord; } catch { return undefined; }
}

type Meta = { id: string; created?: unknown; projectId?: unknown; migratedFrom?: { projectId?: unknown }; unfiledFrom?: unknown };
/** A room meta worth touching: a plain object whose id is its (valid) file name; anything else is skipped (BX-R05/S06). */
function readMeta(path: string, file: string): Meta | undefined {
  try {
    const meta = JSON.parse(readFileSync(path, "utf8"));
    return meta && typeof meta === "object" && !Array.isArray(meta) && /^[\w-]+$/.test(meta.id) && `${meta.id}.json` === file ? meta : undefined;
  } catch { return undefined; } // an unreadable meta is left for Rooms to report
}

/** The default project rooms with no project are filed under; created (with its directory) on first need. */
function ensureMigratedProject(home: string, projects: ProjectStore, record: MigrationRecord): { id: string; created: boolean } {
  if (projects.get(MIGRATED_PROJECT_ID)) return { id: MIGRATED_PROJECT_ID, created: false };
  const dir = migratedDir(home);
  record.projectCreated = true; record.done = false; writeRecord(home, record); // BX-R06: recorded before it exists, so no crash can lose it
  mkdirSync(dir, { recursive: true });
  projects.create({ id: MIGRATED_PROJECT_ID, name: MIGRATED_PROJECT_NAME, primaryRepo: dir, scripts: [] });
  return { id: MIGRATED_PROJECT_ID, created: true };
}

/** Startup hook (engine): runs the migration unless it was rolled back or CRANE_NO_ROOM_MIGRATION=1; never throws. */
export function migrateRoomsOnStartup(home: string, projects: ProjectStore): void {
  if (roomMigrationDisabled(home)) return;
  try { migrateRoomsIntoProjects(home, projects); } catch (problem) { console.warn(`[crane] rooms → projects migration skipped: ${(problem as Error).message}`); }
}

/** Files every room (live and in the 回收区) under a project. Idempotent; never touches transcripts. */
export function migrateRoomsIntoProjects(home: string, projects: ProjectStore): MigrationResult {
  const previous = readRecord(home), finished = previous && previous.done !== false;
  const declined = finished && previous.projectCreated && !projects.get(MIGRATED_PROJECT_ID);
  const record: MigrationRecord = previous ?? { version: 1, at: Date.now(), projectCreated: false, moved: [] };
  const known = new Set(projects.list().map((project) => project.id));
  let moved = 0;
  let projectId: string | undefined;
  for (const dir of DIRS) {
    const folder = join(home, dir);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".json")).sort()) {
      const path = join(folder, file);
      const meta = readMeta(path, file);
      if (!meta || (typeof meta.projectId === "string" && known.has(meta.projectId))) continue;
      // BX-R09: once a run finished, a room filed before (and since taken out) or unfiled by a project delete stays put,
      // and a default project the user deleted is not made again: what would go there stays in 「最近」.
      if (finished && (meta.migratedFrom || meta.unfiledFrom || declined)) continue;
      if (!projectId) {
        projectId = ensureMigratedProject(home, projects, record).id;
        known.add(projectId);
      }
      const backup = join(backupRoot(home), dir, file);
      const from = typeof meta.projectId === "string" ? meta.projectId : undefined;
      try { // BX-R05: one meta that cannot be written is skipped, not the end of the whole migration
        if (!existsSync(backup)) { mkdirSync(join(backupRoot(home), dir), { recursive: true }); copyFileSync(path, backup); }
        writeJsonAtomic(path, { ...meta, projectId, migratedFrom: { kind: "room", at: Date.now(), ...(from ? { projectId: from } : {}) } });
      } catch (problem) { console.warn(`[crane] rooms → projects: ${dir}/${file} left as it is (${(problem as Error).message})`); continue; }
      record.moved.push({ dir, id: file.slice(0, -5), ...(from ? { from } : {}) });
      moved++;
    }
  }
  if (moved || record.done === false || !existsSync(markerPath(home))) { delete record.done; writeRecord(home, record); }
  return { moved, ...(projectId ? { projectId } : {}), backupDir: backupRoot(home) };
}

/**
 * Undo (BX-R07): every meta the migration filed loses the `projectId` / `migratedFrom` it wrote (a dangling project id
 * it replaced comes back); everything the user changed since — title, members, sessions, seal, pins — is kept. A meta
 * unchanged since the migration goes back byte for byte from its backup. A room the user re-filed under another
 * project keeps that project. The default project goes when the migration made it (its record says so, or it is the
 * migration's own id and directory — BX-R06) and nothing is filed there any more; the record is removed.
 * The off mark is written first, so a crash halfway never lets the next start migrate the half-restored rooms again.
 */
export function rollbackRoomsIntoProjects(home: string, projects: ProjectStore): { restored: number } {
  mkdirSync(join(home, "state"), { recursive: true });
  writeJsonAtomic(offPath(home), { off: true, at: Date.now(), reason: "rollback-migration" });
  let restored = 0;
  for (const dir of DIRS) {
    if (!existsSync(join(home, dir))) continue;
    for (const file of readdirSync(join(home, dir)).filter((name) => name.endsWith(".json"))) {
      const target = join(home, dir, file);
      const meta = readMeta(target, file);
      if (!meta?.migratedFrom) continue;
      const { migratedFrom, ...rest } = meta;
      const undone: Meta = rest;
      if (meta.projectId === MIGRATED_PROJECT_ID) {
        delete undone.projectId;
        if (typeof migratedFrom.projectId === "string") undone.projectId = migratedFrom.projectId;
      }
      const backup = DIRS.map((d) => join(backupRoot(home), d, file)).find((path) => existsSync(path));
      if (backup && isDeepStrictEqual(readMeta(backup, file), undone)) copyFileSync(backup, target);
      else writeJsonAtomic(target, undone);
      restored++;
    }
  }
  const record = readRecord(home), project = projects.get(MIGRATED_PROJECT_ID);
  if (project && (record?.projectCreated || project.primaryRepo === migratedDir(home))) {
    const stillUsed = DIRS.some((dir) => existsSync(join(home, dir)) && readdirSync(join(home, dir)).filter((f) => f.endsWith(".json")).some((f) => {
      try { return JSON.parse(readFileSync(join(home, dir, f), "utf8")).projectId === MIGRATED_PROJECT_ID; } catch { return false; }
    }));
    if (!stillUsed) projects.remove(MIGRATED_PROJECT_ID);
  }
  rmSync(markerPath(home), { force: true });
  return { restored };
}

/** `crane rooms migrate`: lifts the off mark a rollback left and files the rooms again (the env switch still wins). */
export function resumeRoomMigration(home: string, projects: ProjectStore): MigrationResult {
  rmSync(offPath(home), { force: true });
  return migrateRoomsIntoProjects(home, projects);
}

/** `crane rooms migration-status`: what the CLI prints, without changing anything. */
export function roomMigrationStatus(home: string): { migrated: number; disabled: boolean; by?: "rollback" | "env"; backupDir: string } {
  const by = existsSync(offPath(home)) ? "rollback" : process.env.CRANE_NO_ROOM_MIGRATION === "1" ? "env" : undefined;
  return { migrated: readRecord(home)?.moved.length ?? 0, disabled: Boolean(by), ...(by ? { by } : {}), backupDir: backupRoot(home) };
}

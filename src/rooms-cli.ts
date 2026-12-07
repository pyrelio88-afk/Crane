/**
 * iter-1203 补漏 C — `crane rooms …`: the 群聊 → 项目 migration's rollback / resume / status from the command line.
 * Runs before Crane is constructed (its startup would migrate again) and takes the home lease, so it refuses while a
 * server or chat is running. The rollback itself writes the off mark (room-migration.ts), so no env switch is needed.
 */
import { join } from "node:path";
import { acquireHomeLease } from "./home-lease.ts";
import { ProjectStore } from "./projects.ts";
import { resumeRoomMigration, rollbackRoomsIntoProjects, roomMigrationStatus } from "./room-migration.ts";

export function roomsCommand(home: string, sub: string | undefined) {
  if (sub === "migration-status") {
    const status = roomMigrationStatus(home);
    console.log(`${status.migrated} room(s) migrated; startup migration ${status.disabled ? `off (${status.by === "env" ? "CRANE_NO_ROOM_MIGRATION=1" : "rolled back"})` : "on"}. Backups: ${status.backupDir}`);
    return;
  }
  if (sub !== "rollback-migration" && sub !== "migrate") throw new Error("usage: crane rooms rollback-migration | migrate | migration-status");
  const release = acquireHomeLease(home);
  try {
    const projects = new ProjectStore(home);
    if (sub === "migrate") {
      const res = resumeRoomMigration(home, projects);
      console.log(`Filed ${res.moved} room(s) under projects. Startup migration is on again${process.env.CRANE_NO_ROOM_MIGRATION === "1" ? " (but CRANE_NO_ROOM_MIGRATION=1 still turns it off)" : ""}.`);
      return;
    }
    const { restored } = rollbackRoomsIntoProjects(home, projects);
    console.log(`Restored ${restored} room meta file(s) from ${join(home, "rooms-backup-iter1203")}. Crane will no longer move rooms into projects on start (undo with \`crane rooms migrate\`).`);
  } finally { release(); }
}


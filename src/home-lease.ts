import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

const OWNER = /^(\d+)-[a-f0-9-]{36}\.owner$/;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function gone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return errorCode(error) === "ESRCH"; }
}

function removeEmpty(dir: string) {
  try { rmdirSync(dir); }
  catch (error) {
    // A new published lease is already nonempty. It belongs to that writer.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
  }
}

/** Exclusive on one computer and local filesystem. Each owner publishes its marker atomically. */
export function acquireHomeLease(home: string): () => void {
  const host = hostname();
  const id = `${process.pid}-${randomUUID()}.owner`;
  const lease = join(home, ".core-writer");
  const staging = join(home, `.core-writer-${id}`);
  const stagingMarker = join(staging, id);
  mkdirSync(home, { recursive: true });
  mkdirSync(staging, { mode: 0o700 });
  let published = false;
  try {
    writeFileSync(stagingMarker, host, { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < 16; attempt++) {
      let publishError: unknown;
      try {
        renameSync(staging, lease);
        published = true;
        return () => {
          try { unlinkSync(join(lease, id)); } catch { return; }
          try { removeEmpty(lease); } catch {}
        };
      } catch (error) { publishError = error; }

      let entries: string[];
      try {
        if (!lstatSync(lease).isDirectory()) throw new Error("Crane home writer lease must be a directory");
        entries = readdirSync(lease);
      } catch (error) {
        if (errorCode(error) === "ENOENT" && ["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(errorCode(publishError) ?? "")) continue;
        throw errorCode(error) === "ENOENT" ? publishError : error;
      }
      if (!entries.length) { removeEmpty(lease); continue; }
      const match = entries.length === 1 ? OWNER.exec(entries[0]) : null;
      const pid = Number(match?.[1]);
      if (!match || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) throw new Error("Crane home writer lease has an invalid owner; refusing to write");
      const prior = join(lease, entries[0]);
      try {
        if (!lstatSync(prior).isFile() || readFileSync(prior, "utf8") !== host) throw new Error("Crane home writer lease belongs to another computer or has an invalid owner");
      } catch (error) { if (errorCode(error) === "ENOENT") continue; throw error; }
      if (!gone(pid)) throw new Error(`Crane home is already in use by PID ${pid}. Close the running server or chat before starting another writer.`);

      // Remove only this owner's unique marker. A stale observation cannot remove the next writer.
      try { unlinkSync(prior); }
      catch (error) { if (errorCode(error) === "ENOENT") continue; throw error; }
      removeEmpty(lease);
    }
    throw new Error("Crane home writer lease is busy; try again");
  } finally {
    if (!published) {
      try { unlinkSync(stagingMarker); } catch {}
      try { removeEmpty(staging); } catch {}
    }
  }
}

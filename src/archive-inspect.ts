/** Offline, interactive OS-owner review. No HTTP route and no initialization, migration or restore. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { redactLogText } from "./security/redact.ts";
import { archiveHint, type Manifest } from "./project-trash.ts";

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("不可核对");
}

function owner(s: Stats) {
  check(s.uid === process.getuid?.() && !(s.mode & 0o022));
}
function folder(home: string, ...parts: string[]) {
  let p = home;
  for (const dir of ["", ...parts]) {
    p = join(p, dir);
    const s = lstatSync(p);
    check(s.isDirectory());
    owner(s);
  }
  check(realpathSync(p) === p);
  return p;
}

function file(path: string) {
  const s = lstatSync(path);
  owner(s);
  check(s.isFile() && s.nlink === 1 && s.size > 0 && s.size <= 2_000_000);
  return [s.dev, s.ino, s.ctimeMs, s.size, s.mtimeMs].join(":");
}
function read(path: string, stamp = file(path)) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check([s.dev, s.ino, s.ctimeMs, s.size, s.mtimeMs].join(":") === stamp);
    const text = readFileSync(fd, "utf8");
    check(file(path) === stamp);
    return text;
  } finally { closeSync(fd); }
}

const absent = (p: string) => !lstatSync(p, { throwIfNoEntry: false });
const label = (s: string) => redactLogText(s.replace(/[\p{Cf}]/gu, "")).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
  .replace(/(?:[a-z]+:\/\/|[a-z]:[\\/]|[~/\\])[^\s]*/gi, "[已隐藏]").trim();

function locate(home: string, ref: string) {
  check(absent(join(home, ".core-writer")));
  const dir = folder(home, "state", "project-restore-missing");
  const files = readdirSync(dir).filter(f => /^[a-f0-9-]{36}\.json$/.test(f) && archiveHint(f, "", 0).slice(0, 32) === ref.slice(0, 32));
  check(files.length === 1);
  const name = files[0];
  const metaPath = join(dir, name);
  const m: Manifest = JSON.parse(read(metaPath));
  const idx = JSON.parse(read(join(folder(home, "state", "project-restore-index"), name)));
  check(m?.version === 1 && !m.generation && Number.isSafeInteger(m.at) && Array.isArray(m.rooms) && Array.isArray(m.code)
    && idx?.digest === hash(m) && Array.isArray(idx.omitted));
  const matches = idx.omitted.filter((i: number) => Number.isSafeInteger(i) && i >= 0 && i < m.rooms.length + m.code.length
    && archiveHint(name, idx.digest, i) === ref);
  check(matches.length === 1);
  const n = matches[0], room = n < m.rooms.length;
  const row = room ? m.rooms[n] : m.code[n - m.rooms.length];
  check(typeof row.id === "string" && /^[\w-]+$/.test(row.id) && typeof row.title === "string");
  let path: string, members: string[] = [];
  if (room) {
    const live = folder(home, "rooms"), dir = folder(home, "rooms-trash");
    check(absent(join(live, row.id + ".json")) && absent(join(live, row.id + ".jsonl")));
    const record = JSON.parse(read(join(dir, row.id + ".json")));
    check(record?.id === row.id && !record.projectId && record.unfiledFrom?.projectId === m.project.id
      && !record.unfiledFrom.generation && record.title === row.title);
    check(Array.isArray(record.members) && record.members.every((id: unknown) => typeof id === "string"));
    members = record.members;
    path = join(dir, row.id + ".jsonl");
  } else {
    const { role } = m.code[n - m.rooms.length];
    check(typeof role === "string" && /^[\w-]+$/.test(role));
    const live = folder(home, "roles", role, "sessions");
    check(absent(join(live, row.id + ".jsonl")) && absent(join(live, row.id + ".out")));
    const trash = folder(home, "roles", role, "sessions-trash");
    const prefix = row.id + ".";
    const logs = readdirSync(trash).filter(f => f.startsWith(prefix) && f.endsWith(".jsonl"));
    check(logs.length === 1 && /^\d+-[a-f0-9]{8}\.jsonl$/.test(logs[0].slice(prefix.length)));
    const when = Number(logs[0].slice(prefix.length).split("-")[0]);
    // The filesystem clock can precede the receipt itself. Never infer membership from mtime.
    check(Number.isSafeInteger(when) && when >= m.at);
    path = join(trash, logs[0]);
  }
  const stamp = file(path);
  const written = lstatSync(path).mtime.toISOString();
  return { path, stamp, room, members, written, cutoff: m.at, name: label(row.title).slice(0, 100) };
}

/** Project generation is unprovable. Show only a bounded selection of ordinary dialogue, never raw events. */
function excerpts(text: string, { room, members, cutoff }: ReturnType<typeof locate>) {
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    const e = JSON.parse(raw);
    // A later entry rules out inspection, even if it would not itself appear in the excerpt.
    check(Number.isSafeInteger(e?.ts) && e.ts <= cutoff);
    if (lines.length >= 40 || typeof e.text !== "string") continue;
    const speaker = room ? e.from : e.type;
    if (room ? (e.issue || e.kind === "stop" || e.type || speaker === "system" || (e.status && e.status !== "done") ||
      (speaker !== "user" && !(e.status === "done" && members.includes(speaker))))
      : speaker !== "user" && speaker !== "assistant") continue;
    const content = label(e.text);
    if (content) lines.push((speaker === "user" ? "我" : "助手") + "：" + content.slice(0, 1000));
  }
  check(lines.length);
  return lines.join("\n");
}

export async function inspectArchive(root: string, args: string[]) {
  const uid = process.getuid?.();
  if (args.length !== 1 || !/^[a-f0-9]{64}$/.test(args[0])) throw new Error("请从项目回收区复制完整的核对命令。");
  if (!["linux", "darwin"].includes(process.platform) || !uid || uid !== process.geteuid?.() || !stdin.isTTY || !stdout.isTTY || process.env.SSH_CONNECTION
    || process.env.SSH_TTY || fstatSync(0).uid !== uid || fstatSync(1).uid !== uid) {
    throw new Error("请使用原系统账户，在原电脑的 macOS 或 Linux 本机终端中核对。");
  }
  const home = resolve(root);
  let busy: boolean;
  try { busy = !absent(join(home, ".core-writer")); } catch { throw new Error("无法核对这台电脑的 Crane 状态。"); }
  if (busy) throw new Error("请先退出这台电脑上的 Crane 和正在运行的对话。");
  try {
    const record = locate(home, args[0]);
    stdout.write(`${record.room ? "群聊" : "Code"} · ${record.name} · 存档最后写入 ${record.written}\n`);
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const confirm = await rl.question("仅标识相同，无法确认属于这次删除。输入 1 只读查看该存档文字节选，回车取消：");
      if (confirm.trim() !== "1") return;
    } finally { rl.close(); }
    check(hash(locate(home, args[0])) === hash(record));
    const out = excerpts(read(record.path, record.stamp), record);
    check(hash(locate(home, args[0])) === hash(record));
    stdout.write("只读节选，可选择复制（最多 40 条，每条 1000 字符，已隐藏部分敏感信息）。未恢复会话。\n" + out + "\n");
  } catch { throw new Error("没有可安全核对的唯一存档，或存档已变化。未恢复或修改任何会话。"); }
}

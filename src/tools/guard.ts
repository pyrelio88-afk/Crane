import { createHash, randomBytes } from "node:crypto";
import { constants, lstatSync, openSync, closeSync, fstatSync, readSync, opendirSync, mkdirSync, renameSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import type { Dir, Stats } from "node:fs";
import { dirname, join, relative, resolve, sep, win32, isAbsolute } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { spawn } from "node:child_process";
import { isIP } from "node:net";
import type { ToolSpec, ToolContext } from "../types.ts";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { scrubbedEnv } from "../security/env.ts";
import { redactText } from "../security/redact.ts";

// Original, deliberately small heuristics: no bundled signatures or vulnerability database.
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g;
const TOKEN = /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[\w-]{35}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}\b)/g;
const PASSWORD = /(?:^|[\s,{;])["']?(?:[\w.-]*[_-])?(?:password|passwd|pwd)["']?\s*[:=]\s*(?:"([^"\r\n]{8,256})"|'([^'\r\n]{8,256})'|([^\s"'`,;#}]{8,256}))/gi;
const placeholder = (v: string) => /^(?:\$|<|\*{3}|x{4,}$|\.{3}|your[-_]|example(?:[-_]|$)|change[-_]?me$|redacted$|null$|undefined$|process\.env\b|Deno\.env\b|os\.environ\b|env\()/i.test(v);
const MAX_FINDINGS = 200, MAX_PACKAGES = 1000, MAX_DETAILS = 100, MAX_ENTRIES = 20_000, MAX_DEPTH = 64;
const LIMITS = {
  max_files: { default: 500, maximum: 2000 },
  max_bytes_per_file: { default: 262_144, maximum: 1_048_576 },
  max_total_bytes: { default: 8_388_608, maximum: 33_554_432 },
  time_budget_ms: { default: 3000, maximum: 10_000 },
};
type Finding = { category: string; severity: "high" | "medium"; path: string; line: number | null; evidence: string; fixHint: string };
type Detail = { path: string; reason: string };
const record = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
const fsReason = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM" ? "permission_denied" : code === "ENOENT" ? "disappeared" : "unreadable_or_unsafe";
};
function scanPath(ctx: ToolContext, path: unknown, opts: { allowMissing?: boolean } = {}): string {
  if (typeof path !== "string" || !path || path.includes("\0")) throw new Error("invalid path");
  const root = resolve(ctx.workspace), absolute = resolve(root, path), rel = relative(root, absolute);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || (process.platform === "win32" && rel.includes(":")))
    throw new Error("path escapes workspace");
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("unsafe workspace");
  // Recheck every ancestor after yields so a swapped workspace junction cannot redirect reads.
  let ancestor = absolute;
  for (;;) {
    const st = opts.allowMissing ? lstatSync(ancestor, { throwIfNoEntry: false }) : lstatSync(ancestor);
    if (st && st.isSymbolicLink()) throw new Error("unsafe workspace");
    const parent = resolve(ancestor, "..");
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return absolute;
}

// Sanitize BEFORE truncation. Never return raw exceptions, content snippets, secret fingerprints,
// registry account identifiers, or a value that was recognized elsewhere in the scanned content.
function label(value: string, secrets: Set<string> = new Set(), max = 240): string {
  if (redactText(value) !== value || [...secrets].some((secret) => value.includes(secret))) return "[redacted]";
  return value.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, max);
}

export const workspace_scan: ToolSpec = {
  name: "workspace_scan",
  description: "Read-only, bounded secret heuristics and package-lock inventory inside this role's workspace only. Returns redacted findings and coverage, NOT a CVE or malware scan. Paths are workspace-relative; skipped/error cases are never clean.",
  risk: "read",
  parameters: {
    type: "object", additionalProperties: false,
    properties: {
      path: { type: "string", description: "Workspace directory or file; default . Never follows links." },
      ...Object.fromEntries(Object.entries(LIMITS).map(([key, limit]) => [key, { type: "integer", minimum: 1, maximum: limit.maximum, default: limit.default }])),
    },
  },
  async run(args, ctx) {
    if (Object.keys(args).some((key) => key !== "path" && !Object.hasOwn(LIMITS, key))) throw new Error("Unknown workspace_scan option");
    const limits = Object.fromEntries(Object.entries(LIMITS).map(([key, limit]) => {
      const value = args[key] === undefined ? limit.default : args[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > limit.maximum)
        throw new Error(`${key} must be an integer between 1 and ${limit.maximum}`);
      return [key, value];
    }));
    const started = performance.now();
    const findings: Finding[] = [], errors: Detail[] = [], skipped: Detail[] = [];
    const skipCounts: Record<string, number> = {}, secrets = new Set<string>();
    const lockfiles: { path: string; status: string; packages: { name: string; version: string | null; integrity: boolean }[] }[] = [];
    const coverage = { entries_visited: 0, files_considered: 0, files_read: 0, text_files_scanned: 0, bytes_read: 0,
      traversal_complete: false, skipped: 0, errors: 0, findings_omitted: 0, packages_omitted: 0 };
    let stopped: string | null = null, packageCount = 0;
    const stop = (why: string) => { stopped ??= why; };
    const check = () => {
      if (ctx.signal?.aborted) stop("cancelled");
      if (performance.now() - started >= limits.time_budget_ms) stop("time_budget");
      return !stopped;
    };
    const rel = (p: string) => relative(resolve(ctx.workspace), p).split(sep).join("/") || ".";
    const skip = (p: string, reason: string) => {
      coverage.skipped++; skipCounts[reason] = (skipCounts[reason] ?? 0) + 1;
      if (skipped.length < MAX_DETAILS) skipped.push({ path: rel(p), reason });
    };
    const error = (p: string, reason: string) => {
      coverage.errors++;
      if (errors.length < MAX_DETAILS) errors.push({ path: rel(p), reason });
    };
    const finding = (item: Finding) => {
      if (findings.length < MAX_FINDINGS) findings.push(item);
      else coverage.findings_omitted++;
    };
    const remember = (secret: string) => {
      if (secrets.size < 2048) secrets.add(secret);
      else stop("secret_limit");
    };
    const scanSecrets = (text: string, path: string) => {
      let line = 0;
      for (const value of text.split(/\r?\n/)) {
        if (!check()) break;
        line++;
        for (const [category, re] of [["private_key", PRIVATE_KEY], ["token", TOKEN], ["password_assignment", PASSWORD]] as const) {
          let found = false;
          for (const match of value.matchAll(re)) {
            const secret = category === "password_assignment" ? match[1] ?? match[2] ?? match[3] : match[0];
            if (category === "password_assignment" && placeholder(secret)) continue;
            remember(secret); found = true;
            if (stopped) break;
          }
          if (found) finding({ category, severity: "high", path, line,
            evidence: "High-confidence secret pattern detected; matched value and surrounding text withheld.",
            fixHint: "Confirm privately; if genuine, revoke/rotate the credential, then remove it and review history. Confirm each change separately." });
          if (stopped) break;
        }
      }
    };
    const inventory = (text: string, path: string) => {
      const item: typeof lockfiles[number] = { path, status: "observed", packages: [] };
      lockfiles.push(item);
      let data: unknown;
      try { data = JSON.parse(text); }
      catch { item.status = "unknown"; error(resolve(ctx.workspace, path), "invalid_lockfile_json"); return; }
      const add = (name: string, pkg: unknown) => {
        if (!check()) { item.status = "partial"; return; }
        if (!record(pkg)) { item.status = "partial"; error(resolve(ctx.workspace, path), "invalid_package_entry"); return; }
        if (packageCount >= MAX_PACKAGES) { coverage.packages_omitted++; item.status = "partial"; return; }
        packageCount++;
        const validName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) && name.length <= 214;
        const version = typeof pkg.version === "string" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(pkg.version) ? pkg.version : null;
        const integrity = typeof pkg.integrity === "string" && pkg.integrity.trim().length > 0;
        item.packages.push({ name: validName ? name : "[invalid-name]", version, integrity });
        if (!validName || !version) item.status = "partial";
        if (!integrity && !pkg.link) finding({ category: "dependency_integrity", severity: "medium", path, line: null,
          evidence: "A lockfile dependency has no integrity field; this alone does not establish tampering or a vulnerability.",
          fixHint: "Review the lockfile and package source. Local/git dependencies may legitimately omit integrity; confirm before regenerating it." });
      };
      if (!record(data) || ![1, 2, 3].includes(data.lockfileVersion)) {
        item.status = "unknown"; error(resolve(ctx.workspace, path), "unsupported_lockfile_format"); return;
      }
      if (data.lockfileVersion >= 2 && record(data.packages)) {
        for (const [key, pkg] of Object.entries(data.packages)) {
          if (!check()) { item.status = "partial"; break; }
          if (!key) continue; // root project, not an installed dependency
          const name = key.split("node_modules/").at(-1)!;
          add(record(pkg) && typeof pkg.name === "string" ? pkg.name : name, pkg);
        }
      } else if (data.lockfileVersion === 1 && record(data.dependencies)) {
        const pending = [data.dependencies];
        while (pending.length && check()) {
          for (const [name, pkg] of Object.entries(pending.pop()!)) {
            if (!check()) break;
            add(name, pkg);
            if (record(pkg) && record(pkg.dependencies)) pending.push(pkg.dependencies);
          }
        }
        if (stopped) item.status = "partial";
      } else { item.status = "unknown"; error(resolve(ctx.workspace, path), "unsupported_lockfile_format"); }
    };
    const readText = (path: string, before: Stats): string | null => {
      let fd: number | undefined;
      try {
        scanPath(ctx, path);
        fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const opened = fstatSync(fd);
        if (!opened.isFile() || !sameFile(before, opened) || opened.nlink > 1) { skip(path, "changed_or_linked"); return null; }
        scanPath(ctx, path);
        const bytes = Buffer.alloc(opened.size);
        let offset = 0;
        while (offset < bytes.length && check()) {
          const n = readSync(fd, bytes, offset, Math.min(65536, bytes.length - offset), offset);
          if (!n) break;
          offset += n; coverage.bytes_read += n;
        }
        if (stopped) return null;
        if (offset !== bytes.length || !sameFile(opened, fstatSync(fd)) || !sameFile(opened, lstatSync(scanPath(ctx, path)))) {
          skip(path, "changed_during_read"); return null;
        }
        coverage.files_read++;
        // NUL/control bytes and invalid UTF-8 are unknown, not silently treated as safe text.
        if (bytes.some((b) => b === 0 || b < 9 || (b > 13 && b < 32))) { skip(path, "binary"); return null; }
        try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { skip(path, "binary_or_non_utf8"); return null; }
      } finally { if (fd !== undefined) closeSync(fd); }
    };
    const stack: { path: string; dir: Dir; depth: number }[] = [];
    const visit = (path: string, depth: number) => {
      if (!check()) return;
      coverage.entries_visited++;
      try {
        const st = lstatSync(path);
        if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) { skip(path, "link"); return; }
        // Ancestors are verified once per directory (below) and again around every file read
        // (readText): walking the whole chain per entry would spend the budget on syscalls.
        if (st.isDirectory()) {
          scanPath(ctx, path);
          if (depth >= MAX_DEPTH) { skip(path, "depth_limit"); return; }
          stack.push({ path, dir: opendirSync(path), depth });
        } else if (st.isFile()) {
          if (coverage.files_considered >= limits.max_files) { stop("max_files"); return; }
          coverage.files_considered++;
          if (st.size > limits.max_bytes_per_file) { skip(path, "file_size_limit"); return; }
          if (coverage.bytes_read + st.size > limits.max_total_bytes) { stop("max_total_bytes"); return; }
          const text = readText(path, st);
          if (text !== null) {
            scanSecrets(text, rel(path));
            if (!stopped) coverage.text_files_scanned++;
            if (!stopped && path.split(sep).at(-1)?.toLowerCase() === "package-lock.json") inventory(text, rel(path));
          }
        } else skip(path, "special_file");
      } catch (e) { error(path, fsReason(e)); }
    };
    let target: string | undefined;
    try {
      if (check()) {
        const root = resolve(ctx.workspace);
        target = scanPath(ctx, args.path === undefined ? "." : args.path);
        // Even explicit paths into excluded trees are not scanned.
        if (relative(root, target).split(sep).some((part) => [".git", "node_modules"].includes(part.toLowerCase()))) skip(target, "excluded_directory");
        else visit(target, 0);
        while (stack.length && check()) {
          if (coverage.entries_visited >= MAX_ENTRIES) { stop("entry_limit"); break; }
          // Yield even for empty/excluded directory trees, so cancellation gets a turn.
          await yieldTurn();
          if (!check()) break;
          const top = stack.at(-1)!;
          let entry;
          // One lstat per entry rather than a full ancestor walk: a directory that became a link
          // (or vanished) meanwhile is dropped here, and file reads still re-verify every ancestor.
          try {
            const st = lstatSync(top.path);
            if (st.isSymbolicLink() || !st.isDirectory()) { error(top.path, "unsafe_workspace"); top.dir.closeSync(); stack.pop(); continue; }
            entry = top.dir.readSync();
          }
          catch (e) { error(top.path, fsReason(e)); top.dir.closeSync(); stack.pop(); continue; }
          if (!entry) { top.dir.closeSync(); stack.pop(); continue; }
          const path = join(top.path, entry.name);
          if ([".git", "node_modules"].includes(entry.name.toLowerCase())) {
            coverage.entries_visited++; skip(path, "excluded_directory"); continue;
          }
          visit(path, top.depth + 1);
        }
        coverage.traversal_complete = !stopped && stack.length === 0;
      }
    } catch { error(resolve(ctx.workspace), "invalid_or_unsafe_path"); }
    finally { for (const { dir } of stack) { try { dir.closeSync(); } catch {} } }
    const partial = !!stopped || coverage.skipped > 0 || coverage.errors > 0 || coverage.findings_omitted > 0 || lockfiles.some((item) => item.status !== "observed");
    for (const item of [...findings, ...errors, ...skipped, ...lockfiles]) item.path = label(item.path, secrets);
    for (const lock of lockfiles) for (const pkg of lock.packages) {
      pkg.name = label(pkg.name, secrets);
      if (pkg.version) pkg.version = label(pkg.version, secrets);
    }
    return JSON.stringify({ tool: "workspace_scan", scope: "role_workspace", path: target ? label(rel(target), secrets) : ".",
      status: stopped === "cancelled" ? "cancelled" : !coverage.text_files_scanned && partial ? "unknown" : partial ? "partial" : "completed",
      assessment: findings.length ? "findings_require_review" : coverage.text_files_scanned ? "no_findings_in_scanned_content" : "not_assessed",
      findings, coverage: { ...coverage, status: partial ? "partial" : "complete", stop_reason: stopped, elapsed_ms: Math.ceil(performance.now() - started),
        limits: { ...limits, max_entries: MAX_ENTRIES, max_depth: MAX_DEPTH, max_findings: MAX_FINDINGS, max_packages: MAX_PACKAGES },
        skip_counts: skipCounts, unvisited_files: coverage.traversal_complete && !coverage.skipped && !coverage.errors ? 0 : "unknown", detail_limit: MAX_DETAILS },
      skipped, errors, dependencies: { lockfiles, vulnerabilities: { status: "not_checked", reason: "No current vulnerability database; inventory and integrity presence are not a CVE scan." } },
      limitations: ["Heuristic patterns only; no malware scan or proof of absence. Placeholders are ignored; unrecognized secrets can be missed.",
        "Excluded, linked, binary/non-UTF8, oversized or unreadable content is not assessed. Paths may be redacted.",
        "Not an OS sandbox or atomic filesystem snapshot; time/abort checks are cooperative between bounded synchronous filesystem operations."] });
  },
};

const CHECK_LIMITS = { antivirus: 32, startup: 64, tcp_listeners: 64, hotfixes: 20 } as const;
type CheckName = keyof typeof CHECK_LIMITS;
type HealthCheck = { status: "observed" | "unknown" | "not_supported"; reason?: string; truncated: boolean; rows: Record<string, unknown>[] };
const HEALTH_TIMEOUT_MS = 15_000, HEALTH_OUTPUT_BYTES = 131_072;

// Entire command is constant. Query only projected properties: never User/InstalledBy/Command,
// process command lines, credentials, file contents, remote hosts, or mutation cmdlets.
const HEALTH_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Check($Limit, [scriptblock]$Query) {
  try {
    $Rows = @(& $Query)
    if ($Rows.Count -eq 0) { return @{status='unknown';reason='no_records';truncated=$false;rows=@()} }
    return @{status='observed';truncated=($Rows.Count -gt $Limit);rows=@($Rows | Select-Object -First $Limit)}
  } catch {
    $Reason = 'query_failed'
    if ($_.CategoryInfo.Category -in @('PermissionDenied','SecurityError') -or $_.Exception.HResult -eq -2147024891 -or $_.Exception.NativeErrorCode -eq 2) { $Reason = 'permission_denied' }
    elseif ($_.Exception -is [System.Management.Automation.CommandNotFoundException] -or $_.Exception.NativeErrorCode -in @(3,5) -or $_.Exception.HResult -in @(-2147217394,-2147217392)) { $Reason = 'component_unavailable' }
    return @{status='unknown';reason=$Reason;truncated=$false;rows=@()}
  }
}
$Checks = @{}
$Checks.antivirus = Check 32 {
  Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntivirusProduct -Property displayName,productState |
    Select-Object -First 33 | ForEach-Object { @{name=[string]$_.displayName;productState=[int]$_.productState} }
}
$Checks.startup = Check 64 {
  Get-CimInstance -ClassName Win32_StartupCommand -Property Name,Location |
    Select-Object -First 65 | ForEach-Object {
      $Location = 'other'
      if ($_.Location -match '^HKLM|^HKEY_LOCAL_MACHINE') { $Location = 'machine_registry' }
      elseif ($_.Location -match '^HKU|^HKCU|^HKEY_USERS|^HKEY_CURRENT_USER') { $Location = 'user_registry' }
      elseif ($_.Location -match 'Common Startup') { $Location = 'common_startup_folder' }
      elseif ($_.Location -match 'Startup') { $Location = 'user_startup_folder' }
      @{name=[string]$_.Name;location=$Location}
    }
}
$Checks.tcp_listeners = Check 64 {
  Get-NetTCPConnection -State Listen | Select-Object -First 65 | ForEach-Object {
    @{address=[string]$_.LocalAddress;port=[int]$_.LocalPort;pid=[int]$_.OwningProcess}
  }
}
$Checks.hotfixes = Check 20 {
  Get-CimInstance -ClassName Win32_QuickFixEngineering -Property HotFixID,InstalledOn | ForEach-Object {
    $Date = [datetime]::MinValue
    $Installed = $null
    if ([datetime]::TryParse([string]$_.InstalledOn, [ref]$Date)) { $Installed = $Date.ToString('yyyy-MM-dd') }
    @{id=[string]$_.HotFixID;installedOn=$Installed}
  } | Sort-Object { $_.installedOn } -Descending | Select-Object -First 21
}
$Checks | ConvertTo-Json -Depth 5 -Compress
`;

function unknownChecks(reason: string, status: "unknown" | "not_supported" = "unknown"): Record<CheckName, HealthCheck> {
  return Object.fromEntries(Object.keys(CHECK_LIMITS).map((key) => [key, { status, reason, truncated: false, rows: [] }])) as unknown as Record<CheckName, HealthCheck>;
}
function projectRow(key: CheckName, row: unknown): Record<string, unknown> | null {
  if (!record(row)) return null;
  const name = () => typeof row.name === "string" && row.name.length > 0 ? label(row.name, undefined, 80) : null;
  if (key === "antivirus" && name() && Number.isInteger(row.productState) && row.productState >= 0 && row.productState <= 0xffffff)
    return { name: name(), productState: row.productState };
  if (key === "startup" && name() && ["machine_registry", "user_registry", "common_startup_folder", "user_startup_folder", "other"].includes(row.location))
    return { name: name(), location: row.location };
  if (key === "tcp_listeners" && typeof row.address === "string" && isIP(row.address) && Number.isInteger(row.port) && row.port > 0 && row.port <= 65535 && Number.isInteger(row.pid) && row.pid >= 0 && row.pid <= 0xffffffff)
    return { address: row.address, port: row.port, pid: row.pid };
  if (key === "hotfixes" && typeof row.id === "string" && /^KB\d{4,10}$/i.test(row.id) && (row.installedOn === null || (typeof row.installedOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.installedOn))))
    return { id: row.id, installedOn: row.installedOn };
  return null;
}
function parseHealth(text: string): Record<CheckName, HealthCheck> {
  const checks = unknownChecks("invalid_output");
  let data: unknown;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return checks; }
  if (!record(data)) return checks;
  for (const key of Object.keys(CHECK_LIMITS) as CheckName[]) {
    const item = data[key];
    if (!record(item)) continue;
    if (item.status === "unknown") {
      checks[key].reason = ["permission_denied", "component_unavailable", "query_failed", "no_records"].includes(item.reason) ? item.reason : "query_failed";
    } else if (item.status === "observed" && Array.isArray(item.rows) && typeof item.truncated === "boolean") {
      const selected = item.rows.slice(0, CHECK_LIMITS[key]).map((row: unknown) => projectRow(key, row));
      const rows = selected.filter((row): row is Record<string, unknown> => row !== null);
      const invalid = rows.length !== selected.length;
      checks[key] = { status: !rows.length || invalid ? "unknown" : "observed", rows,
        truncated: item.truncated || item.rows.length > CHECK_LIMITS[key],
        ...(!rows.length || invalid ? { reason: invalid ? "invalid_output" : "no_records" } : {}) };
    }
  }
  return checks;
}

function spawnReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" ? "component_unavailable" : code === "EACCES" || code === "EPERM" ? "permission_denied" : "process_error";
}
function healthProcess(ctx: ToolContext): Promise<Record<CheckName, HealthCheck>> {
  return new Promise((done) => {
    if (ctx.signal?.aborted) { done(unknownChecks("cancelled")); return; }
    let child: ReturnType<typeof spawn> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false, bytes = 0;
    const chunks: Buffer[] = [];
    const finish = (checks: Record<CheckName, HealthCheck>, terminate = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
      if (terminate) {
        // The fixed script starts no subprocesses. Only terminate this invocation's child.
        try { child?.kill("SIGKILL"); } catch {}
        child?.stdout?.destroy(); child?.stderr?.destroy(); child?.unref();
      }
      done(checks);
    };
    const abort = () => finish(unknownChecks("cancelled"), true);
    try {
      const systemDir = win32.join(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows", "System32");
      // Do not accept role PATH, COMSPEC, PSModulePath, script or platform overrides.
      const env = scrubbedEnv(process.env, { forbidValues: ctx.env?.forbidValues }, "win32");
      env.PATH = systemDir;
      env.PSModulePath = win32.join(systemDir, "WindowsPowerShell", "v1.0", "Modules");
      child = spawn(win32.join(systemDir, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", HEALTH_SCRIPT], {
        shell: false, windowsHide: true, cwd: systemDir, env, stdio: ["ignore", "pipe", "pipe"],
      });
      const collect = (data: Buffer | string, stdout: boolean) => {
        if (settled) return;
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        bytes += chunk.length;
        if (bytes > HEALTH_OUTPUT_BYTES) { finish(unknownChecks("output_limit"), true); return; }
        if (stdout) chunks.push(chunk);
      };
      child.stdout!.on("data", (data) => collect(data, true));
      child.stderr!.on("data", (data) => collect(data, false));
      child.on("error", (error: NodeJS.ErrnoException) => finish(unknownChecks(spawnReason(error)), true));
      child.once("close", (code) => {
        if (!settled) finish(code === 0 ? parseHealth(Buffer.concat(chunks).toString("utf8")) : unknownChecks("process_failed"));
      });
      timer = setTimeout(() => finish(unknownChecks("timeout"), true), HEALTH_TIMEOUT_MS);
      ctx.signal?.addEventListener("abort", abort, { once: true });
      if (ctx.signal?.aborted) abort();
    } catch (error) { finish(unknownChecks(spawnReason(error)), true); }
  });
}

export const system_health: ToolSpec = {
  name: "system_health",
  description: "Read-only Windows system observations: SecurityCenter antivirus registrations, startup names/locations, TCP listeners and recent hotfixes. Requires the existing exec approval gate for each call. No scripts/commands/paths accepted, no remediation, no security-health guarantee.",
  risk: "exec",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  async run(args, ctx) {
    if (Object.keys(args).length) throw new Error("system_health accepts no arguments");
    const supported = process.platform === "win32";
    const checks = supported ? await healthProcess(ctx) : unknownChecks("Windows checks are unavailable on this platform", "not_supported");
    return JSON.stringify({ tool: "system_health", scope: "local_system", platform: supported ? "win32" : "other",
      status: !supported ? "not_supported" : Object.values(checks).every((check) => check.status === "observed" && !check.truncated) ? "observations_only" : "partial",
      checks, limits: { timeout_ms: HEALTH_TIMEOUT_MS, output_bytes: HEALTH_OUTPUT_BYTES, rows_per_check: CHECK_LIMITS },
      limitations: ["Observed is not healthy. WSC registration/productState alone does not verify active protection or signature freshness.",
        "Startup locations are coarse categories; no account, credential, executable command line or full startup command is collected.",
        "Listeners are not proof of exposure or compromise. Hotfix history is incomplete and does not establish patch compliance.",
        "Permission failures, missing components, empty/invalid results, cancellation and limits remain unknown; no elevation, changes or downloads."] });
  },
};

const QUARANTINE_DIR = ".crane-quarantine";
const QUARANTINE_SKIP_DIRS = new Set([".git", "node_modules", ".crane", QUARANTINE_DIR]);
const RESIDUAL_DIRS = new Map<string, string>([
  [".playwright-mcp", "playwright_mcp"],
  [".pytest_cache", "pytest_cache"],
  ["__pycache__", "pycache"],
]);
const RESIDUAL_EXACT = new Map<string, string>([
  [".ds_store", "os_metadata"],
  ["thumbs.db", "os_metadata"],
]);
const RESIDUAL_EXTS: readonly [string, string][] = [
  [".crane-tmp", "crane_temp"],
  [".tmp", "temp"],
  [".bak", "backup"],
  [".orig", "merge_backup"],
  [".swp", "editor_swap"],
  [".swo", "editor_swap"],
];
const MAX_QUARANTINE_ITEMS = 500;
const MAX_QUARANTINE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const BATCH_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

type QuarantineItem = { path: string; sha256: string; sizeBytes: number };
type QuarantineManifest = { batchId: string; createdAt: string; restoredAt?: string; items: QuarantineItem[] };

function residualCategory(relPath: string): string | null {
  const parts = relPath.split("/");
  if (parts.some((p) => QUARANTINE_SKIP_DIRS.has(p.toLowerCase()))) return null;
  for (let i = 0; i < parts.length - 1; i++) {
    const cat = RESIDUAL_DIRS.get(parts[i].toLowerCase());
    if (cat) return cat;
  }
  const base = parts.at(-1)!.toLowerCase();
  const exact = RESIDUAL_EXACT.get(base);
  if (exact) return exact;
  for (const [ext, cat] of RESIDUAL_EXTS) if (base.endsWith(ext)) return cat;
  return null;
}

function workspaceRelPath(ctx: ToolContext, raw: unknown): { abs: string; rel: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) throw new Error("invalid workspace-relative path");
  const forward = raw.replace(/\\/g, "/");
  if (isAbsolute(forward) || win32.isAbsolute(forward) || forward.includes(":"))
    throw new Error("path must be workspace-relative");
  const root = resolve(ctx.workspace);
  const abs = scanPath(ctx, raw, { allowMissing: true });
  const rel = relative(root, abs).split(sep).join("/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel))
    throw new Error("path escapes workspace or names root");
  return { abs, rel };
}

function isProtectedPath(relPath: string): boolean {
  return relPath.split("/").some((part) => QUARANTINE_SKIP_DIRS.has(part.toLowerCase()));
}

function readRegularBytes(ctx: ToolContext, absPath: string, maxBytes = MAX_QUARANTINE_FILE_BYTES): { bytes: Buffer; stat: Stats; sha256: string } {
  scanPath(ctx, absPath, { allowMissing: true });
  const before = lstatSync(absPath, { throwIfNoEntry: false });
  if (!before) throw new Error("target file does not exist");
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
    throw new Error("target must be a regular file without symlinks or hardlinks");
  if (before.size > maxBytes) throw new Error("file exceeds quarantine byte limit");
  let fd: number | undefined;
  try {
    fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened))
      throw new Error("target changed or is linked");
    scanPath(ctx, absPath);
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      ctx.signal?.throwIfAborted();
      const n = readSync(fd, bytes, offset, Math.min(65_536, bytes.length - offset), offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== bytes.length || !sameFile(opened, fstatSync(fd)) || !sameFile(opened, lstatSync(scanPath(ctx, absPath))))
      throw new Error("target changed while reading");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { bytes, stat: opened, sha256 };
  } catch (err) {
    if (err instanceof Error && ["target file does not exist", "target must be a regular file without symlinks or hardlinks", "file exceeds quarantine byte limit", "target changed or is linked", "target changed while reading", "unsafe workspace", "path escapes workspace", "invalid path"].includes(err.message))
      throw err;
    if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
    throw new Error(`target unreadable (${fsReason(err)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseManifest(ctx: ToolContext, expectedBatchId: string, manifestAbs: string): QuarantineManifest {
  const { bytes } = readRegularBytes(ctx, manifestAbs, MAX_MANIFEST_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new Error("invalid quarantine manifest JSON"); }
  if (!record(parsed)) throw new Error("invalid quarantine manifest");
  if (parsed.batchId !== expectedBatchId || typeof parsed.createdAt !== "string" || !Array.isArray(parsed.items))
    throw new Error("invalid quarantine manifest metadata");
  if (parsed.restoredAt !== undefined && typeof parsed.restoredAt !== "string")
    throw new Error("invalid quarantine manifest restoredAt");
  if (parsed.items.length === 0 || parsed.items.length > MAX_QUARANTINE_ITEMS)
    throw new Error("invalid quarantine manifest item count");
  const seen = new Set<string>();
  const items: QuarantineItem[] = [];
  for (const rawItem of parsed.items) {
    if (!record(rawItem) || typeof rawItem.path !== "string" || typeof rawItem.sha256 !== "string" ||
        !SHA256_RE.test(rawItem.sha256) || !Number.isSafeInteger(rawItem.sizeBytes) || rawItem.sizeBytes < 0)
      throw new Error("invalid quarantine manifest item");
    const { rel } = workspaceRelPath(ctx, rawItem.path);
    if (rel !== rawItem.path || isProtectedPath(rel) || seen.has(rel))
      throw new Error("unsafe or duplicate item path in quarantine manifest");
    seen.add(rel);
    items.push({ path: rel, sha256: rawItem.sha256, sizeBytes: rawItem.sizeBytes });
  }
  return {
    batchId: parsed.batchId,
    createdAt: parsed.createdAt,
    ...(parsed.restoredAt ? { restoredAt: parsed.restoredAt } : {}),
    items,
  };
}

function validateBatchId(batchId: unknown): string {
  if (typeof batchId !== "string" || !BATCH_ID_RE.test(batchId) || batchId === "." || batchId === "..")
    throw new Error("invalid batchId");
  return batchId;
}

function ensureRealDir(ctx: ToolContext, relDir: string): string {
  const abs = scanPath(ctx, relDir, { allowMissing: true });
  const existing = lstatSync(abs, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error("quarantine path is not a safe directory");
    return abs;
  }
  mkdirSync(abs, { recursive: true });
  const created = lstatSync(abs);
  if (created.isSymbolicLink() || !created.isDirectory()) throw new Error("quarantine path is not a safe directory");
  return scanPath(ctx, abs);
}

async function scanQuarantineCandidates(ctx: ToolContext) {
  const root = scanPath(ctx, ".");
  const candidates: { path: string; category: string; sizeBytes: number }[] = [];
  const stack: { path: string; dir: Dir; depth: number }[] = [];
  let visited = 0;
  let skippedCount = 0;
  let truncated = false;
  const rel = (p: string) => relative(root, p).split(sep).join("/");
  const check = () => {
    if (ctx.signal?.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
    return visited < MAX_ENTRIES;
  };
  const visit = (path: string, depth: number) => {
    if (!check()) { truncated = true; return; }
    visited++;
    let st: Stats;
    try { st = lstatSync(path); } catch { skippedCount++; return; }
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) { skippedCount++; return; }
    if (st.isDirectory()) {
      try { scanPath(ctx, path); } catch { skippedCount++; return; }
      if (depth >= MAX_DEPTH) { skippedCount++; return; }
      try { stack.push({ path, dir: opendirSync(path), depth }); } catch { skippedCount++; }
    } else if (st.isFile()) {
      const r = rel(path);
      const category = residualCategory(r);
      if (category) candidates.push({ path: label(r), category, sizeBytes: st.size });
    } else {
      skippedCount++;
    }
  };
  try {
    check();
    stack.push({ path: root, dir: opendirSync(root), depth: 0 });
    while (stack.length) {
      if (!check()) { truncated = true; break; }
      await yieldTurn();
      if (!check()) { truncated = true; break; }
      const top = stack.at(-1)!;
      let entry;
      try {
        const st = lstatSync(top.path);
        if (st.isSymbolicLink() || !st.isDirectory()) { top.dir.closeSync(); stack.pop(); skippedCount++; continue; }
        entry = top.dir.readSync();
      } catch {
        try { top.dir.closeSync(); } catch {}
        stack.pop(); skippedCount++; continue;
      }
      if (!entry) { top.dir.closeSync(); stack.pop(); continue; }
      if (QUARANTINE_SKIP_DIRS.has(entry.name.toLowerCase())) { visited++; continue; }
      visit(join(top.path, entry.name), top.depth + 1);
    }
  } finally {
    for (const { dir } of stack) { try { dir.closeSync(); } catch {} }
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));
  const totalBytes = candidates.reduce((sum, c) => sum + c.sizeBytes, 0);
  return { tool: "workspace_quarantine", action: "scan", candidates, totalBytes, ...(skippedCount ? { skippedCount } : {}), ...(truncated ? { truncated } : {}) };
}

export const workspace_quarantine: ToolSpec = {
  name: "workspace_quarantine",
  description: "Reversible workspace hygiene: scan for residual dev/AI clutter files (dry-run), quarantine files into .crane-quarantine/<batchId> with SHA-256 manifest, list batches, or restore with SHA-256 verification. Never follows links or permanently deletes files; requires write approval.",
  risk: "write",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["scan", "quarantine", "list", "restore"] },
      paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_QUARANTINE_ITEMS },
      allowCustomPaths: { type: "boolean" },
      batchId: { type: "string" },
      overwrite: { type: "boolean" },
    },
  },
  async run(args, ctx) {
    if (!record(args)) throw new Error("arguments must be an object");
    const allowed = new Set(["action", "paths", "allowCustomPaths", "batchId", "overwrite"]);
    if (Object.keys(args).some((k) => !allowed.has(k))) throw new Error("unknown workspace_quarantine option");
    const action = args.action;
    if (action !== "scan" && action !== "quarantine" && action !== "list" && action !== "restore")
      throw new Error("action must be scan, quarantine, list, or restore");
    ctx.signal?.throwIfAborted();

    if (action === "scan") {
      return JSON.stringify(await scanQuarantineCandidates(ctx));
    }

    if (action === "list") {
      scanPath(ctx, ".");
      const qDirAbs = join(resolve(ctx.workspace), QUARANTINE_DIR);
      const qStat = lstatSync(qDirAbs, { throwIfNoEntry: false });
      if (!qStat) return JSON.stringify({ tool: "workspace_quarantine", action: "list", batches: [] });
      if (qStat.isSymbolicLink() || !qStat.isDirectory()) throw new Error("unsafe quarantine directory");
      scanPath(ctx, qDirAbs);
      const batches: Record<string, unknown>[] = [];
      const dir = opendirSync(qDirAbs);
      try {
        for (;;) {
          ctx.signal?.throwIfAborted();
          const entry = dir.readSync();
          if (!entry) break;
          if (!BATCH_ID_RE.test(entry.name) || entry.name === "." || entry.name === "..") continue;
          const bAbs = join(qDirAbs, entry.name);
          const bStat = lstatSync(bAbs, { throwIfNoEntry: false });
          if (!bStat || bStat.isSymbolicLink() || !bStat.isDirectory()) continue;
          try {
            const mAbs = scanPath(ctx, join(bAbs, "manifest.json"));
            const manifest = parseManifest(ctx, entry.name, mAbs);
            batches.push({
              batchId: manifest.batchId,
              createdAt: manifest.createdAt,
              ...(manifest.restoredAt ? { restoredAt: manifest.restoredAt } : {}),
              items: manifest.items.map((it) => ({ path: label(it.path), sha256: it.sha256, sizeBytes: it.sizeBytes })),
              totalBytes: manifest.items.reduce((s, it) => s + it.sizeBytes, 0),
            });
          } catch {
            batches.push({ batchId: entry.name, status: "corrupt_manifest", items: [] });
          }
        }
      } finally { dir.closeSync(); }
      batches.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || String(b.batchId).localeCompare(String(a.batchId)));
      return JSON.stringify({ tool: "workspace_quarantine", action: "list", batches });
    }

    if (action === "quarantine") {
      if (args.allowCustomPaths !== undefined && typeof args.allowCustomPaths !== "boolean")
        throw new Error("allowCustomPaths must be a boolean");
      const allowCustom = args.allowCustomPaths === true;
      if (!Array.isArray(args.paths) || args.paths.length === 0 || args.paths.length > MAX_QUARANTINE_ITEMS)
        throw new Error(`paths must be a non-empty list of at most ${MAX_QUARANTINE_ITEMS} items`);

      const targets = new Map<string, { abs: string; rel: string; sha256: string; sizeBytes: number }>();
      for (const rawPath of args.paths) {
        const { abs, rel } = workspaceRelPath(ctx, rawPath);
        if (isProtectedPath(rel)) throw new Error("cannot quarantine protected directory contents");
        if (!allowCustom && !residualCategory(rel))
          throw new Error("path is not a recognized residual clutter file; set allowCustomPaths=true for custom paths");
        if (targets.has(rel)) continue;
        const { stat, sha256 } = readRegularBytes(ctx, abs);
        targets.set(rel, { abs, rel, sha256, sizeBytes: stat.size });
      }

      ensureRealDir(ctx, QUARANTINE_DIR);
      const batchId = `qb_${Date.now()}_${randomBytes(4).toString("hex")}`;
      const batchRel = `${QUARANTINE_DIR}/${batchId}`;
      const batchAbs = ensureRealDir(ctx, batchRel);
      const filesAbs = ensureRealDir(ctx, `${batchRel}/files`);
      const moved: { srcAbs: string; destAbs: string; item: QuarantineItem }[] = [];
      try {
        for (const t of targets.values()) {
          ctx.signal?.throwIfAborted();
          const current = readRegularBytes(ctx, t.abs);
          if (current.sha256 !== t.sha256 || current.stat.size !== t.sizeBytes)
            throw new Error("file changed before quarantine move");
          const destAbs = scanPath(ctx, join(filesAbs, t.rel), { allowMissing: true });
          const destDir = dirname(destAbs);
          mkdirSync(destDir, { recursive: true });
          scanPath(ctx, destDir);
          if (lstatSync(destAbs, { throwIfNoEntry: false })) throw new Error("quarantine destination conflict");
          renameSync(t.abs, destAbs);
          moved.push({ srcAbs: t.abs, destAbs, item: { path: t.rel, sha256: t.sha256, sizeBytes: t.sizeBytes } });
          const verified = readRegularBytes(ctx, destAbs);
          if (verified.sha256 !== t.sha256 || verified.stat.size !== t.sizeBytes)
            throw new Error("quarantined file verification mismatch");
        }
        const createdAt = new Date().toISOString();
        const manifest: QuarantineManifest = { batchId, createdAt, items: moved.map((m) => m.item) };
        const manifestAbs = scanPath(ctx, join(batchAbs, "manifest.json"), { allowMissing: true });
        writeJsonAtomic(manifestAbs, manifest);
        return JSON.stringify({
          tool: "workspace_quarantine",
          action: "quarantine",
          batchId,
          createdAt,
          items: manifest.items.map((it) => ({ path: label(it.path), sha256: it.sha256, sizeBytes: it.sizeBytes })),
          totalBytes: manifest.items.reduce((s, it) => s + it.sizeBytes, 0),
        });
      } catch (err) {
        for (const m of moved.reverse()) {
          try {
            if (!lstatSync(m.srcAbs, { throwIfNoEntry: false })) renameSync(m.destAbs, m.srcAbs);
          } catch {}
        }
        try { rmSync(batchAbs, { recursive: true, force: true }); } catch {}
        if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
        if (err instanceof Error && !(err as NodeJS.ErrnoException).code && !err.message.includes(resolve(ctx.workspace))) throw err;
        throw new Error("quarantine operation failed");
      }
    }

    // action === "restore"
    if (args.overwrite !== undefined && typeof args.overwrite !== "boolean")
      throw new Error("overwrite must be a boolean");
    const overwrite = args.overwrite === true;
    const batchId = validateBatchId(args.batchId);
    const qRoot = scanPath(ctx, QUARANTINE_DIR, { allowMissing: true });
    const qRootStat = lstatSync(qRoot, { throwIfNoEntry: false });
    if (!qRootStat || qRootStat.isSymbolicLink() || !qRootStat.isDirectory()) throw new Error("quarantine directory missing");
    const batchAbs = scanPath(ctx, join(qRoot, batchId), { allowMissing: true });
    const batchStat = lstatSync(batchAbs, { throwIfNoEntry: false });
    if (!batchStat || batchStat.isSymbolicLink() || !batchStat.isDirectory()) throw new Error("quarantine batch not found");
    const filesAbs = scanPath(ctx, join(batchAbs, "files"), { allowMissing: true });
    const filesStat = lstatSync(filesAbs, { throwIfNoEntry: false });
    if (!filesStat || filesStat.isSymbolicLink() || !filesStat.isDirectory()) throw new Error("quarantine batch files directory missing");
    const manifestAbs = scanPath(ctx, join(batchAbs, "manifest.json"), { allowMissing: true });
    const manifest = parseManifest(ctx, batchId, manifestAbs);

    const verifiedPlan: { item: QuarantineItem; bytes: Buffer; destAbs: string }[] = [];
    for (const item of manifest.items) {
      ctx.signal?.throwIfAborted();
      const qFileAbs = scanPath(ctx, join(filesAbs, item.path), { allowMissing: true });
      const { bytes, stat, sha256 } = readRegularBytes(ctx, qFileAbs);
      if (stat.size !== item.sizeBytes || sha256 !== item.sha256)
        throw new Error("quarantine integrity check failed: SHA-256 mismatch");
      const { abs: destAbs } = workspaceRelPath(ctx, item.path);
      const existing = lstatSync(destAbs, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)
          throw new Error("cannot restore over link, directory, or hardlink");
        if (!overwrite) throw new Error("restore destination already exists; set overwrite=true to replace");
      }
      verifiedPlan.push({ item, bytes, destAbs });
    }

    for (const entry of verifiedPlan) {
      ctx.signal?.throwIfAborted();
      scanPath(ctx, entry.destAbs, { allowMissing: true });
      const destDir = dirname(entry.destAbs);
      mkdirSync(destDir, { recursive: true });
      scanPath(ctx, destDir);
      if (!overwrite) {
        writeFileSync(entry.destAbs, entry.bytes, { flag: "wx", mode: 0o644 });
      } else {
        const existing = lstatSync(entry.destAbs, { throwIfNoEntry: false });
        if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1))
          throw new Error("cannot restore over link, directory, or hardlink");
        const tmp = join(destDir, `.crane-restore-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
        try {
          writeFileSync(tmp, entry.bytes, { flag: "wx", mode: 0o644 });
          renameSync(tmp, entry.destAbs);
        } catch (err) {
          try { unlinkSync(tmp); } catch {}
          throw err;
        }
      }
    }

    const restoredAt = new Date().toISOString();
    writeJsonAtomic(manifestAbs, { ...manifest, restoredAt });
    return JSON.stringify({
      tool: "workspace_quarantine",
      action: "restore",
      batchId,
      restoredAt,
      items: manifest.items.map((it) => ({ path: label(it.path), sha256: it.sha256, sizeBytes: it.sizeBytes })),
    });
  },
};

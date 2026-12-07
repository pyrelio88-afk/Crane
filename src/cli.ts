import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Crane } from "./engine.ts";
import { finalizeHome, prepareHome } from "./home-init.ts";
import { acquireHomeLease } from "./home-lease.ts";
import { startServer, lanAddresses } from "./server.ts";
import { DeviceStore } from "./auth.ts";
import { ensureCert } from "./tls.ts";
import { resolveServeNetwork } from "./deploy.ts";
import "./qr.js"; // classic script: defines globalThis.CraneQR for CLI pairing output
import { PRESETS } from "./providers/presets.ts";
import { parseSince } from "./usage.ts";
import { syncMagpieUsage } from "./magpie-usage.ts";
import { installCrashGuard } from "./crash-guard.ts";
import { roomsCommand } from "./rooms-cli.ts";

const args = process.argv.slice(2);
const cmd = args[0] ?? "help";
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : "true") : undefined;
};

/** Printed every time the server is opened to the LAN. Plain words, both languages. */
const LAN_WARNING = (tls: boolean) => `
  ${tls ? "注意" : "注意（明文 HTTP）"}：只在你完全信任的家庭网络里使用 --lan。${tls ? "已启用 TLS，但同一网络里的设备仍能尝试连接这台电脑。" : "同一 Wi-Fi 上的任何人都能看到配对码和设备令牌，拿到令牌就能完全操作这台电脑上的 Agent。"}不要在公共、公司、学校或酒店网络上使用。${tls ? "" : "需要加密可加 --tls（手机要手动信任证书一次）。"}
  Warning${tls ? "" : " (plain HTTP)"}: use --lan only on a home network you fully trust. ${tls ? "TLS is on, but devices on the same network can still try to reach this computer." : "Anyone on the same Wi-Fi can read pairing codes and device tokens, and a token gives full control of the agents on this computer."} Never use it on public, office, school or hotel networks.${tls ? "" : " Add --tls to encrypt (the phone must trust the certificate once)."}`;

async function main() {
  const home = process.env.CRANE_HOME ?? join(homedir(), ".crane");
  if (cmd === "help" || cmd === "--help") {
    console.log(`Crane — every role is its own agent.

  crane serve [--port 7788] [--lan] [--tls]   start Crane and the bundled UI (legacy/local use)
  crane serve --api-only --public-url https://crane.example.com [--json]   native-client API behind your own HTTPS reverse proxy
  crane serve --host <IP> --tls         bind a specific interface (direct non-loopback binding requires TLS)
  crane serve --desktop [--lan]       installed desktop app Core; loopback by default, LAN requires an explicit private-network opt-in
  crane chat <role> [--mode plan|ask|act]   talk to a role in the terminal (/mode, /todo, /compact inside)
  crane roles                         list roles and their account pools
  crane pair [--port 7788] [--lan] [--tls]   print a one-time pairing link/code (valid 2 min) for a phone or browser
  crane devices [revoke <id>]         list paired devices / revoke one
  crane accounts [role]               account pool health (disabled / cooling / unsupported models)
  crane accounts test [role]          send one real 1-token request per account (costs a tiny amount)
  crane accounts reset <role> [acct]  clear disabled/cooldown state
  crane accounts import <uri> [--owner <role>]   import provider from magpie://import?... or crane://import-provider?...
  crane accounts batch-keys <providerId> <file>  batch-import keys from file (# comments, | / ---- supported)
  crane usage [--role r] [--source all|crane|magpie] [--since 7d|today|month|all|YYYY-MM-DD]   tokens and cost per role/account/model
  crane usage import-magpie [--file <path>] [--dry-run] [--full] [--json]   import & deduplicate local Magpie token history (no credentials copied)
  crane memory <role> [tidy]          show a role's memory / consolidate it with the fast model (old file archived)
  crane rewind <role> [id] [--diff] [--yes]   list workspace checkpoints / show a diff / roll back
  crane mcp <role> [approve <server>]  MCP servers, pin state (tool descriptions changed?) / re-approve after review
  crane audit [verify|tail [n]]       check the tamper-evident audit log (approvals, modes, permissions, MCP)
  crane rooms rollback-migration      undo the 群聊 → 项目 migration (stop Crane first); later starts no longer migrate
  crane rooms migrate                 file the rooms under projects again (lifts the rollback's off mark)
  crane rooms migration-status        what was migrated and whether the startup migration is off
  crane presets                       built-in provider presets ("preset": "deepseek" in an account)
  crane init                          create ~/.crane with example roles

Home: ${home}   (override with CRANE_HOME)`);
    return;
  }

  // Before Crane is constructed: its startup would migrate again. The lease refuses while a server or chat is running.
  if (cmd === "rooms") return roomsCommand(home, args[1]);

  if (cmd === "serve" || cmd === "chat") process.once("exit", acquireHomeLease(home));
  const rolesDir = join(home, "roles.d");
  const { marker, createdRoles } = prepareHome(home, rolesDir);
  const crane = new Crane({ home, rolesDir });
  if (createdRoles) console.log(`Created ${crane.rolesDir} with example roles. Add your API keys in the account pool.`);
  finalizeHome(marker);

  if (cmd === "init") return;

  if (cmd === "roles") {
    for (const a of crane.agents.values()) {
      const i = a.info();
      console.log(`${i.avatar ?? "•"} ${i.id}  [${typeof i.runtime === "object" ? `external:${(i.runtime as any).agent}` : i.runtime}]  ${i.name}`);
      console.log(`    accounts: ${i.accounts.map((x) => `${x.id}(${x.model})`).join(", ")}`);
      console.log(`    tools:    ${i.tools.map((t) => t.name).join(", ")}`);
    }
    return;
  }

  if (cmd === "pair" || cmd === "serve") {
    const lan = flag("lan") === "true";
    const desktop = cmd === "serve" && flag("desktop") === "true";
    const apiOnly = cmd === "serve" && flag("api-only") === "true";
    const publicUrl = cmd === "serve" ? flag("public-url") : undefined;
    const network = cmd === "serve" ? resolveServeNetwork({
      lan, desktop, tls: flag("tls") === "true", apiOnly,
      ...(flag("host") ? { host: flag("host") } : {}),
      ...(publicUrl ? { publicUrl } : {}),
    }) : { host: lan ? "0.0.0.0" : "127.0.0.1", tls: flag("tls") === "true", apiOnly: false };
    const tls = network.tls;
    let port = Number(flag("port") ?? 7788);
    if (!Number.isInteger(port) || port < (cmd === "pair" ? 1 : 0) || port > 65535)
      throw new Error("--port must be an integer between 1 and 65535 (serve also accepts 0).");
    const devices = new DeviceStore(crane.home);
    if (devices.migrateLegacy()) console.log("Migrated the old ~/.crane/token to a device entry (header auth only).");
    // Fail closed: with --tls and no certificate we do not start at all (never silently plain HTTP).
    const cert = tls ? ensureCert(crane.home, lan ? lanAddresses() : (network.host !== "127.0.0.1" && network.host !== "localhost" && network.host !== "::1" ? [network.host] : [])) : null;
    if (cmd === "serve") {
      // The launcher hands its one-time secret over the environment; scrub it at once so tools never inherit it.
      const desktopSecret = process.env.CRANE_DESKTOP_SECRET;
      delete process.env.CRANE_DESKTOP_SECRET;
      installCrashGuard({ audit: (kind, data) => crane.audit.append(kind, data) });
      if (cert) console.log(`TLS ${cert.created ? "certificate created" : "certificate"}: ${cert.dir}\n  SHA-256 ${cert.fingerprint256}\n  Your phone will warn about it once: compare this fingerprint, then trust it (iOS: install the profile, then Settings → General → About → Certificate Trust Settings).`);
      const { recovered, port: listeningPort, fellBack } = await startServer(crane, {
        port, host: network.host, devices, apiOnly: network.apiOnly, trustedProxy: !!network.publicUrl, ...(cert ? { tls: { key: cert.key, cert: cert.cert, fingerprint256: cert.fingerprint256 } } : {}),
        handleSignals: true, ...(desktop ? { desktop: true, desktopSecret, onShutdown: () => process.exit(0) } : { onShutdown: () => process.exit(0) }),
      });
      if (fellBack) console.log(`Port ${port} was busy; using ${listeningPort} instead.`);
      port = listeningPort;
      for (const r of recovered)
        console.log(r.reasked ? `  ↻ ${r.roleId}/${r.sessionId}: ${r.reasked} approval(s) waiting from before the restart — asked again` : `  ↻ ${r.roleId}/${r.sessionId}: unfinished turn closed as interrupted`);
      if (desktop) {
        console.log(lan
          ? `Crane desktop server is listening on the local network (port ${port}, pid ${process.pid}). Pair a phone from Settings › 设备与局域网接入 (Devices & LAN access).\n${LAN_WARNING(tls)}`
          : `Crane desktop server on http://127.0.0.1:${port}/ (pid ${process.pid}).`);
        return;
      }
    }
    const scheme = tls ? "https" : "http";
    if (cmd === "serve" && !lan && !network.apiOnly && flag("json") !== "true") {
      console.log(`Crane is running on ${scheme}://127.0.0.1:${port}/`);
      return;
    }
    const { code, expires } = devices.createPairing();
    const ips = lan ? lanAddresses() : [];
    const endpoint = network.publicUrl?.replace(/\/$/, "")
      ?? (lan && ips[0] ? `${scheme}://${ips[0]}:${port}`
        : network.host === "0.0.0.0" || network.host === "::" ? `${scheme}://127.0.0.1:${port}` : `${scheme}://${network.host.includes(":") ? `[${network.host}]` : network.host}:${port}`);
    const pairingUri = `crane://pair?server=${encodeURIComponent(endpoint)}&code=${encodeURIComponent(code)}${cert?.fingerprint256 ? `&cert256=${encodeURIComponent(cert.fingerprint256)}` : ""}`;
    if (flag("json") === "true") {
      if (lan) console.error(LAN_WARNING(tls));
      console.log(JSON.stringify({ server: endpoint, code, expiresAt: expires, pairingUri }));
      return;
    }
    console.log(cmd === "serve" ? "Crane is running." : "One-time pairing code (expires in 2 minutes, single use; pairing any device retires it):");
    console.log(`  Code: ${code}`);
    if (network.apiOnly) {
      console.log(`  Native client server: ${endpoint}`);
      console.log(`  Pairing URI (one-time code; never a device token): ${pairingUri}`);
      if (stdout.isTTY && !process.env.NO_COLOR) {
        const QR = (globalThis as any).CraneQR;
        console.log(`\n${QR.ansi(QR.encode(pairingUri))}\n  ↑ Pairing URI for the future Crane Android client (not shipped yet)`);
      }
      if (network.publicUrl) console.log("  Public access must terminate HTTPS at your own reverse proxy; this process listens on loopback.");
      if (lan) console.log(LAN_WARNING(tls));
    } else {
      console.log(`  This computer: ${scheme}://127.0.0.1:${port}/`);
      if (lan) {
        for (const ip of ips) console.log(`  Phone (same Wi-Fi): ${scheme}://${ip}:${port}/#pair=${code}`);
        // Native deep link carries only the server origin and one-time code, never a device token.
        if (ips[0] && stdout.isTTY && !process.env.NO_COLOR) {
          const QR = (globalThis as any).CraneQR;
          console.log(`\n${QR.ansi(QR.encode(pairingUri))}\n  ↑ Scan with the Crane Android app`);
        }
        console.log(LAN_WARNING(tls));
      } else if (cmd === "serve") console.log("  Add --lan to open it to your phone on the same Wi-Fi.");
    }
    return;
  }

  if (cmd === "devices") {
    const devices = new DeviceStore(crane.home);
    devices.migrateLegacy();
    if (args[1] === "revoke") {
      if (!args[2]) throw new Error("usage: crane devices revoke <id>");
      console.log(devices.revoke(args[2]) ? `revoked ${args[2]}` : `no device ${args[2]}`);
      return;
    }
    const list = devices.list();
    if (!list.length) console.log("No paired devices. Run `crane pair`.");
    for (const d of list) {
      const seen = d.lastSeen ? new Date(d.lastSeen).toLocaleString() : "never";
      console.log(`${d.id}  ${d.name}  paired ${new Date(d.created).toLocaleString()}  last seen ${seen}`);
    }
    return;
  }

  if (cmd === "memory") {
    const a = crane.agent(args[1] ?? "");
    if (args[2] === "tidy") {
      const r = await crane.tidyMemory(a.role.id);
      console.log(r.changed ? `Tidied ${r.before} → ${r.after} lines with ${r.model} (${r.accountId}). Old file kept at ${r.archived}` : "Nothing to tidy.");
      return;
    }
    console.log(a.memory.notes() || "(empty)");
    return;
  }

  if (cmd === "rewind") {
    const roleId = args[1];
    if (!roleId || roleId.startsWith("--")) throw new Error("usage: crane rewind <role> [checkpoint] [--session <sid>] [--diff] [--yes]");
    const agent = crane.agent(roleId);
    if (!agent.snapshots.enabled) throw new Error(`snapshots are off for ${roleId}: ${agent.snapshots.disabledReason}`);
    const id = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
    const session = flag("session");
    if (!id) {
      const list = agent.snapshots.list({ sessionId: session && session !== "true" ? session : undefined, limit: 30 });
      if (!list.length) console.log("No checkpoints yet.");
      for (const c of list) console.log(`${c.id.slice(0, 10)}  ${new Date(c.ts).toLocaleString()}  ${c.kind.padEnd(6)} ${c.label}`);
      console.log("\ncrane rewind <role> <id> --diff   show what a rewind would undo\ncrane rewind <role> <id> --yes    roll the workspace back (a safety checkpoint is taken first)");
      return;
    }
    const cp = agent.snapshots.find(id);
    if (!cp) throw new Error(`no checkpoint ${id} (use at least 7 characters of the id)`);
    const d = await agent.snapshots.diff(cp.id);
    console.log(`Checkpoint ${cp.id.slice(0, 10)} — ${cp.label}\n${d.files.length} file(s) differ from now:`);
    for (const f of d.files) console.log(`  ${f.status.padEnd(2)} ${f.path}  +${f.added} -${f.removed}`);
    if (flag("diff") === "true") console.log("\n" + d.patch);
    if (!d.files.length) { console.log("Nothing to roll back."); return; }
    let ok = flag("yes") === "true";
    if (!ok) {
      const rl = createInterface({ input: stdin, output: stdout });
      ok = /^y/i.test((await rl.question("Roll the workspace back to this checkpoint? [y/N] ")).trim());
      rl.close();
    }
    if (!ok) { console.log("Cancelled."); return; }
    const r = await crane.restoreCheckpoint(roleId, cp.id, session && session !== "true" ? session : undefined);
    console.log(`Rewound ${r.files.length} file(s). Undo with: crane rewind ${roleId} ${r.safety.id.slice(0, 10)} --yes`);
    return;
  }

  if (cmd === "mcp") {
    const a = crane.agent(args[1] ?? "");
    if (args[2] === "approve") {
      if (!args[3]) throw new Error("usage: crane mcp <role> approve <server>");
      await a.mcp.ensureStarted();
      const before = a.mcp.status().find((x) => x.name === args[3]);
      if (before?.pin?.state === "changed") console.log(`changes: ${JSON.stringify(before.pin.diff)}`);
      const st: any = a.mcp.approve(args[3]);
      console.log(`${args[3]}: pin ${st.pin?.state ?? "?"} ${st.pin?.hash ?? ""}`);
      await crane.close();
      return;
    }
    await a.mcp.ensureStarted();
    for (const st of a.mcp.status() as any[]) {
      console.log(`${st.name}  [${st.transport}] ${st.state}  pin: ${st.pin?.state ?? "-"}${st.pin?.diff ? ` ${JSON.stringify(st.pin.diff)}` : ""}`);
      for (const w of st.securityWarnings ?? []) console.log(`   ! ${w}`);
    }
    await crane.close();
    return;
  }

  if (cmd === "audit") {
    const sub = args[1] ?? "verify";
    if (sub === "verify") {
      const r = crane.audit.verify();
      if (r.ok) console.log(`audit log OK: ${r.count} entr${r.count === 1 ? "y" : "ies"}, chain head ${r.head?.slice(0, 16)}  (${crane.audit.path})`);
      else { console.log(`audit log BROKEN at line ${r.line} of ${r.count}: ${r.reason}\n  ${crane.audit.path}`); process.exitCode = 2; }
      return;
    }
    if (sub === "tail") {
      for (const e of crane.audit.tail(Number(args[2] ?? 20))) console.log(`${String(e.seq).padStart(5)}  ${e.ts}  ${(e.role ?? "-").padEnd(10)} ${e.kind.padEnd(18)} ${JSON.stringify(e.data).slice(0, 140)}`);
      return;
    }
    throw new Error("usage: crane audit [verify|tail [n]]");
  }

  if (cmd === "presets") {
    for (const p of Object.values(PRESETS))
      console.log(`${p.id.padEnd(18)} ${p.provider.padEnd(9)} ${p.baseUrl.padEnd(56)} ${p.apiKeyEnv ?? "(no key)"}`);
    return;
  }

  if (cmd === "accounts") {
    const sub = args[1];
    if (sub === "import") {
      if (!args[2]) throw new Error("usage: crane accounts import <magpie://import?...> [--owner <role>]");
      const p = crane.changePool((v) => v.importFromUri(args[2], flag("owner")));
      console.log(`Imported provider "${p.name}" (${p.id}) -> ${p.baseUrl} [mode=${p.mode}]`);
      return;
    }
    if (sub === "batch-keys") {
      if (!args[2] || !args[3]) throw new Error("usage: crane accounts batch-keys <providerId> <file>");
      const text = readFileSync(args[3], "utf8");
      const r = crane.changePool((v) => v.addKeysBatch(args[2], text));
      console.log(`Batch import into ${args[2]}: added ${r.added.length}, skipped duplicates ${r.skippedDuplicates}, invalid lines ${r.invalidLines}`);
      return;
    }
    if (sub === "reset") {
      const a = crane.agent(args[2] ?? "");
      a.pool.reset(args[3]);
      console.log(`reset ${args[3] ?? "all accounts"} of ${a.role.id}`);
      return;
    }
    const roleIds = sub === "test" ? (args[2] ? [args[2]] : [...crane.agents.keys()]) : sub ? [sub] : [...crane.agents.keys()];
    for (const rid of roleIds) {
      const a = crane.agent(rid);
      console.log(`${a.role.avatar ?? "•"} ${rid}`);
      if (sub === "test") {
        for (const r of await crane.testAccounts(rid))
          console.log(`   ${r.ok ? "✓" : "✗"} ${r.id.padEnd(20)} ${r.model.padEnd(28)} ${String(r.latencyMs).padStart(6)}ms ${r.ok ? "" : `${r.kind}${r.status ? ` ${r.status}` : ""}: ${r.message ?? ""}`}`);
        continue;
      }
      for (const s of a.pool.status()) {
        const state = s.disabled ? `DISABLED (${s.disabled})` : s.ready ? "ready" : `resting ${Math.ceil(s.cooldownMs / 1000)}s (${s.restKind})`;
        const extra = s.unsupported.length ? `  unsupported: ${s.unsupported.join(",")}` : "";
        console.log(`   ${s.id.padEnd(20)} p${s.priority} w${s.weight}  ${(s.model ?? Object.values(s.models ?? {}).join("/")).padEnd(28)} ${state}${extra}`);
      }
    }
    return;
  }

  if (cmd === "usage") {
    if (args[1] === "import-magpie") {
      const res = await syncMagpieUsage(crane.ledger, crane.home, {
        file: flag("file"),
        dryRun: flag("dry-run") === "true",
        full: flag("full") === "true",
      });
      if (flag("json") === "true") {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.detected) {
        console.log("No local Magpie usage.jsonl was found. Nothing to import.");
      } else {
        console.log(`${res.dryRun ? "[dry-run] " : ""}Magpie usage.jsonl one-time import (${res.incremental ? "incremental" : "full"}): scanned ${res.scannedLines}, imported ${res.imported} record(s), skipped ${res.skippedDuplicates} duplicate(s), ${res.skippedCraneOwn} own Crane record(s), ${res.skippedMalformed} malformed; tokens imported ${res.totalTokensImported}; months: ${res.monthsTouched.join(", ") || "-"}`);
      }
      return;
    }
    const srcRaw = flag("source");
    const source = srcRaw === "crane" || srcRaw === "magpie" ? srcRaw : "all";
    const { currency, rows, totals } = crane.ledger.summary({ since: parseSince(flag("since") ?? "month"), role: flag("role"), source });
    if (!rows.length) { console.log("No usage recorded for this period."); return; }
    console.log(`${"role".padEnd(16)} ${"account".padEnd(20)} ${"model".padEnd(26)} ${"calls".padStart(6)} ${"fail".padStart(5)} ${"input".padStart(10)} ${"output".padStart(9)} ${"cached".padStart(9)} ${"cost".padStart(10)}`);
    for (const r of rows)
      console.log(`${r.role.padEnd(16)} ${r.account.padEnd(20)} ${r.model.padEnd(26)} ${String(r.calls).padStart(6)} ${String(r.failed).padStart(5)} ${String(r.input).padStart(10)} ${String(r.output).padStart(9)} ${String(r.cacheRead).padStart(9)} ${(r.costKnown ? r.cost.toFixed(4) : r.cost ? `≥${r.cost.toFixed(4)}` : "?").padStart(10)}`);
    console.log(`Total: ${totals.calls} calls (Crane ${totals.craneCalls}, Magpie ${totals.magpieCalls}) · in ${totals.input} · out ${totals.output} · cached ${totals.cacheRead} (${Math.round((totals.cacheRate ?? 0) * 100)}% of input)`);
    console.log(currency ? `cost in ${currency} (prices from ~/.crane/prices.json)` : "cost needs a price table: ~/.crane/prices.json (see README)");
    return;
  }

  if (cmd === "chat") {
    const roleId = args[1] ?? [...crane.agents.keys()][0];
    const agent = crane.agent(roleId);
    const session = crane.newSessionId();
    const rl = createInterface({ input: stdin, output: stdout });
    const startMode = flag("mode");
    if (startMode && startMode !== "true") crane.setMode(roleId, session, startMode as any);
    console.log(`${agent.role.avatar ?? ""} ${agent.role.name} (${typeof agent.role.runtime === "object" ? `external:${agent.role.runtime.agent}` : agent.role.runtime}) — mode ${crane.mode(roleId, session)} — /mode plan|ask|act, /todo, /compact — Ctrl+C to quit`);
    for (;;) {
      const text = (await rl.question("\n› ")).trim();
      if (!text) continue;
      if (text.startsWith("/mode")) {
        const m = text.slice(5).trim();
        try { console.log(`  mode: ${m ? crane.setMode(roleId, session, m as any) : crane.mode(roleId, session)}`); } catch (e: any) { console.log(`  ! ${e.message}`); }
        continue;
      }
      if (text === "/todo") {
        const { todo } = crane.state(roleId, session);
        console.log(todo.length ? todo.map((t: any) => `  ${({ not_started: "[ ]", in_progress: "[→]", done: "[✓]", blocked: "[!]" } as any)[t.status]} ${t.text}`).join("\n") : "  (no todo list yet)");
        continue;
      }
      if (text === "/compact" || text.startsWith("/compact ")) {
        const r = await crane.compact(roleId, session, text.slice(8).trim() || undefined).catch((e) => ({ error: e.message }) as any);
        console.log(r.error ? `  ! ${r.error}` : r.compacted ? `  ⇣ compacted: ${r.tokensBefore} → ${r.tokensAfter} tokens` : "  nothing to compact yet");
        continue;
      }
      let streaming = false;
      await crane.send(roleId, session, text, {
        emit: (e) => {
          if (e.type === "delta" && !(e as any).snapshot) { if (!streaming) { stdout.write("\n"); streaming = true; } stdout.write(e.text); }
          if (e.type === "assistant") { if (streaming) stdout.write("\n"); else if (e.text) console.log(`\n${e.text}`); streaming = false; }
          if (e.type === "tool_call") console.log(`  ⚙ ${e.call.name} ${JSON.stringify(e.call.args).slice(0, 160)}`);
          if (e.type === "tool_result") console.log(`  ${e.ok ? "✓" : "✗"} ${e.output.split("\n")[0].slice(0, 160)}`);
          if (e.type === "attempt_failed") console.log(`  ↻ ${e.accountId}: ${e.kind}${e.status ? ` ${e.status}` : ""}`);
          if (e.type === "error") console.log(`  ! ${e.text}`);
          if (e.type === "mode") console.log(`  ◇ mode → ${e.mode}${e.by ? ` (${e.by})` : ""}`);
          if (e.type === "todo") console.log(e.items.map((t: any) => `  ${({ not_started: "[ ]", in_progress: "[→]", done: "[✓]", blocked: "[!]" } as any)[t.status]} ${t.text}`).join("\n"));
          if (e.type === "compaction") console.log(`  ⇣ context compacted: ${e.tokensBefore} → ${e.tokensAfter} tokens (window ${e.window})`);
        },
        approve: async (call, risk, info) => {
          if (info.kind === "plan") {
            console.log(`\n  ── plan ──\n${(info.plan ?? "").split("\n").map((l) => "  " + l).join("\n")}\n  ──────────`);
            const a = (await rl.question("  Approve? [y] run (act) / [k] run, asking each step (ask) / [N]o, keep planning: ")).trim().toLowerCase();
            if (a === "y" || a === "k") return { allow: true, mode: a === "k" ? "ask" : "act" };
            const fb = (await rl.question("  Feedback for the plan (optional): ")).trim();
            return { allow: false, feedback: fb || undefined };
          }
          const a = (await rl.question(`  Allow ${risk} ${call.name} [${info.resources.join(" | ").slice(0, 120)}]? [y]es once / [s]ession / [a]lways / [N]o `)).trim().toLowerCase();
          if (a === "s") return { allow: true, scope: "session" };
          if (a === "a") return { allow: true, scope: "always" };
          return a === "y";
        },
      }).catch((e) => console.log(`  ! ${e.message}`));
    }
  }

  console.error(`unknown command: ${cmd}`);
  process.exit(1);
}

main().catch((e) => { console.error(e.message); process.exit(1); });

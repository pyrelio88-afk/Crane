// Real-Electron isolation smoke for Bot native pages (synthetic fixtures only).
// Run: SMOKE_SYS_PROXY_PORT=17919 http_proxy=http://127.0.0.1:17919 no_proxy= \
//        xvfb-run -a electron --no-sandbox desktop/electron/smoke-isolation.mjs <workdir>
// The env proxy stands in for the OS "system proxy" (Chromium on Linux reads it for mode "system").
// Without SMOKE_SYS_PROXY_PORT the system-proxy checks are reported as skipped.
// Prints one line: BOT_ISOLATION_SMOKE <json>. Exit code 0 only when every check passed.
import { app, BrowserWindow, session } from "electron";
import http from "node:http";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { WebContentsViewManager, accountPartitionFor, importSessionCookies } from "./bot-views.mjs";

const work = process.argv.at(-1)?.startsWith("/") ? process.argv.at(-1) : join(process.cwd(), ".smoke-isolation");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
app.setPath("userData", join(work, "profile"));
app.commandLine.appendSwitch("host-resolver-rules", "MAP *.crane.test 127.0.0.1");
const SYS_PORT = Number(process.env.SMOKE_SYS_PROXY_PORT || 0);
app.disableHardwareAcceleration();

const results = {};
const check = (name, ok, detail) => { results[name] = { ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }; };
const serverHits = [];

function startSite() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://site.crane.test");
    serverHits.push({ path: url.pathname, bot: url.searchParams.get("bot"), via: req.headers["x-via"] ?? "direct" });
    if (url.pathname === "/set") {
      res.setHeader("Set-Cookie", `who=${url.searchParams.get("v")}; Path=/; Max-Age=3600`);
      res.setHeader("content-type", "text/html");
      return res.end(`<title>set</title><p id=v>set ${url.searchParams.get("v")}</p>`);
    }
    if (url.pathname === "/echo") {
      res.setHeader("content-type", "text/html");
      return res.end(`<title>echo</title><pre id=c>${(req.headers.cookie ?? "").replace(/[<>&]/g, "")}</pre><p id=via>${req.headers["x-via"] ?? "direct"}</p>`);
    }
    if (url.pathname.startsWith("/o/oauth2") || url.pathname.startsWith("/signin")) {
      res.setHeader("content-type", "text/html");
      return res.end(`<title>idp</title><pre id=c>${(req.headers.cookie ?? "").replace(/[<>&]/g, "")}</pre>`);
    }
    if (url.pathname === "/download") {
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", "attachment; filename=\"../fixture report.txt\"");
      return res.end("synthetic download");
    }
    res.statusCode = 404; res.end("nope");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

function startProxy(tag, fixedPort = 0) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let target;
    try { target = new URL(req.url); } catch { res.statusCode = 400; return res.end(); }
    hits.push(target.pathname);
    const upstream = http.request({ host: "127.0.0.1", port: target.port, path: target.pathname + target.search, method: req.method,
      headers: { ...req.headers, host: target.host, "x-via": tag } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  });
  server.on("connect", (_req, socket) => { socket.end(); });
  return new Promise((resolve) => server.listen(fixedPort, "127.0.0.1", () => resolve({ server, port: server.address().port, hits })));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); }
  return null;
}

app.whenReady().then(async () => {
  let exitCode = 1;
  const site = await startSite();
  const p1 = await startProxy("P1");
  const p2 = await startProxy("P2");
  const sys = SYS_PORT ? await startProxy("SYS", SYS_PORT) : null;
  const base = `http://site.crane.test:${site.port}`;
  const win = new BrowserWindow({ width: 900, height: 700, show: true, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL("about:blank");
  const states = [];
  win.webContents.send = (topic, payload) => { states.push([topic, payload]); };
  const opened = [];
  const downloads = join(work, "downloads");
  const prompts = [];
  const persisted = [];
  let prompting = false;
  const mgr = new WebContentsViewManager(() => win, {
    shell: { openExternal: async (u) => { opened.push(u); } }, downloadsDir: downloads,
    promptPermission: (p) => { if (!prompting) throw new Error("no shell"); prompts.push(p); },
    persistGrant: async (botId, origin, permissions) => { persisted.push({ botId, origin, permissions }); return permissions.map((permission) => ({ origin, permission, grantedAt: 1 })); },
  });
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  const proxyOf = (p) => async () => ({ proxy: { id: `p${p.port}`, proxyServerUri: `http://127.0.0.1:${p.port}` }, release: () => {} });
  const ready = (botId) => waitFor(() => states.some(([t, s]) => t === "crane-desktop:bot-view-state" && s.botId === botId && s.status === "ready"
    && states.at(-1)?.[1]?.botId === botId && states.at(-1)?.[1]?.status === "ready"));
  const wcOf = (botId) => mgr.views.get(botId)?.view.webContents;
  const text = (botId, sel) => wcOf(botId).executeJavaScript(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`);
  const go = async (botId, url) => { states.length = 0; mgr.navigate(botId, url); await ready(botId); };
  try {
    // 1. Two bots, own partitions, own proxies; cookies set in A are invisible in B.
    const a = await mgr.mount({ botId: "alpha", url: `${base}/set?v=alpha&bot=alpha`, bounds }, proxyOf(p1));
    await ready("alpha");
    const b = await mgr.mount({ botId: "beta", url: `${base}/echo?bot=beta`, bounds }, proxyOf(p2));
    await ready("beta");
    check("distinct_partitions", a.partition === "persist:crane-bot-alpha" && b.partition === "persist:crane-bot-beta", [a.partition, b.partition]);
    const betaSeesBefore = await text("beta", "#c");
    check("cookie_A_not_visible_in_B", !betaSeesBefore.includes("alpha"), betaSeesBefore);
    await go("beta", `${base}/set?v=beta&bot=beta`);
    const jarA = (await session.fromPartition("persist:crane-bot-alpha").cookies.get({ name: "who" })).map((c) => c.value);
    const jarB = (await session.fromPartition("persist:crane-bot-beta").cookies.get({ name: "who" })).map((c) => c.value);
    const jarDefault = (await session.defaultSession.cookies.get({ name: "who" })).map((c) => c.value);
    check("cookie_jars_isolated", jarA.join() === "alpha" && jarB.join() === "beta" && jarDefault.length === 0, { jarA, jarB, jarDefault });
    const viaA = serverHits.filter((h) => h.bot === "alpha").map((h) => h.via);
    const viaB = serverHits.filter((h) => h.bot === "beta").map((h) => h.via);
    check("proxy_per_bot", viaA.length > 0 && viaA.every((v) => v === "P1") && viaB.length > 0 && viaB.every((v) => v === "P2")
      && p1.hits.every((x) => x !== "/echo" || true), { viaA, viaB, p1: p1.hits.length, p2: p2.hits.length });

    // 2. Bot without proxy goes direct, not through either proxy, not system.
    const p1Before = p1.hits.length; const p2Before = p2.hits.length;
    await mgr.mount({ botId: "gamma", url: `${base}/echo?bot=gamma`, bounds, proxy: null });
    await ready("gamma");
    const viaG = serverHits.filter((h) => h.bot === "gamma").map((h) => h.via);
    check("direct_bot_bypasses_other_proxies", viaG.length > 0 && viaG.every((v) => v === "direct") && p1.hits.length === p1Before && p2.hits.length === p2Before, viaG);
    const resolved = await session.fromPartition("persist:crane-bot-gamma").resolveProxy(`${base}/`);
    check("direct_bot_resolves_DIRECT", resolved === "DIRECT", resolved);

    // 2b. 跟随系统代理 is explicit (setProxy mode "system"); 直连 never uses it; a dedicated proxy always wins.
    if (sys) {
      const sysBefore = sys.hits.length;
      await mgr.mount({ botId: "sysbot", url: `${base}/echo?bot=sysbot`, bounds, proxy: null, network: "system" });
      await ready("sysbot");
      const viaS = serverHits.filter((h) => h.bot === "sysbot").map((h) => h.via);
      const resolvedS = await session.fromPartition("persist:crane-bot-sysbot").resolveProxy(`${base}/`);
      check("system_mode_uses_os_proxy", viaS.length > 0 && viaS.every((v) => v === "SYS") && sys.hits.length > sysBefore && resolvedS.includes(String(SYS_PORT)), { viaS, resolvedS });
      check("direct_and_proxy_bots_never_touch_os_proxy", serverHits.filter((h) => ["alpha", "beta", "gamma"].includes(h.bot)).every((h) => h.via !== "SYS"));
      await mgr.mount({ botId: "sysproxy", url: `${base}/echo?bot=sysproxy`, bounds, network: "system" }, proxyOf(p1));
      await ready("sysproxy");
      const viaSP = serverHits.filter((h) => h.bot === "sysproxy").map((h) => h.via);
      check("dedicated_proxy_wins_over_system_mode", viaSP.length > 0 && viaSP.every((v) => v === "P1"), viaSP);
      // Switch the same Bot system -> direct: next load goes direct (no stale pooled socket).
      await mgr.mount({ botId: "sysbot", url: `${base}/echo?bot=sysbot-direct`, bounds, proxy: null, network: "direct" });
      await ready("sysbot");
      const viaSD = serverHits.filter((h) => h.bot === "sysbot-direct").map((h) => h.via);
      check("system_to_direct_switch", viaSD.length > 0 && viaSD.every((v) => v === "direct"), viaSD);
      // A direct Bot that cannot connect while the OS has a proxy is told so and offered the switch.
      states.length = 0;
      const closed = await new Promise((resolve) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const port = s.address().port; s.close(() => resolve(port)); }); });
      await mgr.mount({ botId: "unreach", url: `http://unreachable.crane.test:${closed}/`, bounds, proxy: null, network: "direct" });
      const hint = await waitFor(() => states.find(([t, s]) => t === "crane-desktop:bot-view-state" && s.botId === "unreach" && s.action === "use-system-proxy"));
      check("direct_failure_offers_system_proxy", Boolean(hint) && /系统代理/.test(hint?.[1]?.reason ?? ""), hint?.[1]);
      // Fail-closed is unchanged in system mode: a dedicated proxy that cannot be applied blocks everything.
      const sysHitsBefore = sys.hits.length;
      const eps = session.fromPartition("persist:crane-bot-eps");
      eps.setProxy = () => Promise.reject(new Error("synthetic"));
      const epsBlocked = await mgr.mount({ botId: "eps", url: `${base}/echo?bot=eps`, bounds, network: "system" }, proxyOf(p2));
      await sleep(400);
      check("system_mode_proxy_failure_still_fail_closed", epsBlocked.blocked === true && !mgr.views.has("eps") && !serverHits.some((h) => h.bot === "eps") && sys.hits.length === sysHitsBefore, epsBlocked.reason);
    } else {
      check("system_mode_SKIPPED_no_SMOKE_SYS_PROXY_PORT", true);
    }

    // 2c. Account partitions are bound to their account id; a.b and a_b are distinct jars.
    const accOk = await mgr.mount({ botId: "accbot", url: `${base}/echo?bot=accbot`, bounds, proxy: null, partition: accountPartitionFor("a.b"), accountId: "a.b" });
    await ready("accbot");
    const accWrong = await mgr.mount({ botId: "accbot2", url: `${base}/echo?bot=accbot2`, bounds, proxy: null, partition: accountPartitionFor("a.b"), accountId: "a_b" });
    const accMissing = await mgr.mount({ botId: "accbot3", url: `${base}/echo?bot=accbot3`, bounds, proxy: null, partition: "persist:crane-bot-account-a_b" });
    check("account_partition_bound_to_id", accOk.ok && accOk.partition !== "persist:crane-bot-account-a_b" && accWrong.blocked && accMissing.blocked, { accOk: accOk.partition, accWrong: accWrong.blocked, accMissing: accMissing.blocked });

    // 2d. Session import (system-browser hop return path) writes only the target Bot's jar, only the platform's cookies.
    const zeta = session.fromPartition("persist:crane-bot-zeta");
    const imported = await importSessionCookies(zeta, `who=imported; other=1`, `${base}/`);
    const foreignImport = await importSessionCookies(zeta, JSON.stringify([{ name: "evil", value: "1", domain: ".evil.example" }]), `${base}/`);
    await mgr.mount({ botId: "zeta", url: `${base}/echo?bot=zeta`, bounds, proxy: null });
    await ready("zeta");
    const zetaCookies = await text("zeta", "#c");
    const gammaJar = (await session.fromPartition("persist:crane-bot-gamma").cookies.get({ name: "who" })).map((c) => c.value);
    check("session_import_one_partition", imported.imported === 2 && foreignImport.imported === 0 && zetaCookies.includes("who=imported")
      && !gammaJar.includes("imported") && (await session.defaultSession.cookies.get({ name: "who" })).length === 0, { imported, foreignImport, zetaCookies });

    // 3. Fail-closed: setProxy rejection => no view, no request.
    const delta = session.fromPartition("persist:crane-bot-delta");
    delta.setProxy = () => Promise.reject(new Error("synthetic"));
    const blocked = await mgr.mount({ botId: "delta", url: `${base}/echo?bot=delta`, bounds }, proxyOf(p1));
    await sleep(400);
    check("setProxy_failure_blocks_load", blocked.blocked === true && !mgr.views.has("delta") && !serverHits.some((h) => h.bot === "delta"), blocked.reason);

    // 4. Permissions deny-by-default.
    await mgr.mount({ botId: "alpha", url: `${base}/set?v=alpha&bot=alpha`, bounds }, proxyOf(p1));
    await ready("alpha");
    const notif = await wcOf("alpha").executeJavaScript("Notification.requestPermission()", true);
    const geo = await wcOf("alpha").executeJavaScript("navigator.permissions.query({name:'geolocation'}).then(r=>r.state)");
    check("permissions_denied", notif === "denied" && geo !== "granted", { notif, geo });

    // 4b. Per-Bot permission prompt: deny / allow once / always (stored), never for other Bots.
    prompting = true;
    const answerNext = async (decision) => {
      const p = await waitFor(() => prompts.shift());
      if (p) await mgr.respondPermission(p.id, decision);
      return p;
    };
    const askNotif = () => wcOf("alpha").executeJavaScript("Notification.requestPermission()", true);
    let pending = askNotif();
    const firstPrompt = await answerNext("deny");
    const deniedAnswer = await pending;
    pending = askNotif();
    await answerNext("once");
    const onceAnswer = await pending;
    // "Allow once" lasts for this page session only; clear it so the next request prompts again.
    mgr.updateGrants("alpha", []);
    pending = askNotif();
    await answerNext("always");
    const alwaysAnswer = await pending;
    const storedNoPrompt = await askNotif();
    const promptsAfter = prompts.length;
    const betaNotif = await wcOf("beta").executeJavaScript("Notification.permission", true);
    const geo2 = await wcOf("alpha").executeJavaScript("navigator.permissions.query({name:'geolocation'}).then(r=>r.state)");
    check("permission_prompt_once_always_deny", firstPrompt?.botId === "alpha" && firstPrompt.permissions?.join() === "notifications"
      && deniedAnswer === "denied" && onceAnswer === "granted" && alwaysAnswer === "granted" && storedNoPrompt === "granted" && promptsAfter === 0
      && persisted.length === 1 && persisted[0].botId === "alpha" && betaNotif !== "granted" && geo2 !== "granted",
      { deniedAnswer, onceAnswer, alwaysAnswer, storedNoPrompt, persisted, betaNotif, geo2 });
    mgr.updateGrants("alpha", []);
    const revoked = await wcOf("alpha").executeJavaScript("Notification.permission", true);
    check("permission_revoke", revoked !== "granted", revoked);
    prompting = false;

    // 5. Popups: cross-site -> system browser; OAuth and same-site -> child in SAME partition.
    await wcOf("alpha").executeJavaScript("window.open('https://elsewhere.example/x'); 1", true);
    await sleep(300);
    check("cross_site_popup_to_system_browser", opened.includes("https://elsewhere.example/x") && opened.length === 1, opened);
    // accounts.google.com is HSTS-preloaded, so the fixture IdP is matched by its OAuth path instead.
    const oauthUrl = `http://idp.crane.test:${site.port}/o/oauth2/auth?bot=alpha-oauth`;
    await wcOf("alpha").executeJavaScript(`window.open(${JSON.stringify(oauthUrl)}); 1`, true);
    const oauthWin = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== win && w.webContents.getURL().includes("alpha-oauth")));
    const oauthVia = serverHits.filter((h) => h.bot === "alpha-oauth").map((h) => h.via);
    check("oauth_popup_same_partition_child", Boolean(oauthWin) && oauthWin.webContents.session === session.fromPartition("persist:crane-bot-alpha")
      && !opened.some((u) => u.includes("idp.crane.test")) && oauthVia.length > 0 && oauthVia.every((v) => v === "P1")
      && oauthWin.webContents.getLastWebPreferences?.()?.sandbox !== false, { oauthVia, opened });
    // The IdP refuses the embedded window: popup closes, the Bot shows the recovery state (no UA spoofing).
    states.length = 0;
    if (oauthWin) await oauthWin.webContents.executeJavaScript(`location.href = ${JSON.stringify(`http://idp.crane.test:${site.port}/signin/oauth/error?bot=alpha-reject&error=disallowed_useragent`)}; 1`, true);
    const recovery = await waitFor(() => states.find(([t, s]) => t === "crane-desktop:bot-view-state" && s.botId === "alpha" && s.action === "signin-recovery"));
    await sleep(200);
    check("idp_refusal_recovery", Boolean(recovery) && recovery[1].provider === "idp.crane.test" && (!oauthWin || oauthWin.isDestroyed()), recovery?.[1]);
    await mgr.mount({ botId: "alpha", url: `${base}/set?v=alpha&bot=alpha`, bounds }, proxyOf(p1));
    await ready("alpha");
    const before = BrowserWindow.getAllWindows().length;
    await wcOf("alpha").executeJavaScript(`window.open(${JSON.stringify(`${base}/echo?bot=alpha-popup`)}); 1`, true);
    const child = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== win && w.webContents.getURL().includes("alpha-popup")));
    let popupCookie = "";
    if (child) {
      await waitFor(async () => (await child.webContents.executeJavaScript("document.querySelector('#c')?.textContent ?? ''")).length > 0);
      popupCookie = await child.webContents.executeJavaScript("document.querySelector('#c')?.textContent ?? ''");
    }
    check("same_site_popup_same_partition", Boolean(child) && popupCookie.includes("who=alpha") && BrowserWindow.getAllWindows().length === before + 1, popupCookie);
    const popupVia = serverHits.filter((h) => h.bot === "alpha-popup").map((h) => h.via);
    check("popup_inherits_bot_proxy", popupVia.length > 0 && popupVia.every((v) => v === "P1"), popupVia);
    child?.destroy();

    // 6. Abnormal top-level URLs blocked.
    const urlBefore = wcOf("alpha").getURL();
    for (const bad of ["file:///etc/hosts", "chrome://gpu", "data:text/html,<b>x</b>"]) {
      await wcOf("alpha").executeJavaScript(`try { location.href = ${JSON.stringify(bad)} } catch (e) {} 1`, true);
    }
    await sleep(500);
    check("abnormal_urls_blocked", wcOf("alpha").getURL() === urlBefore, wcOf("alpha").getURL());

    // 7. Download into the per-Bot folder.
    mgr.navigate("alpha", `${base}/download?bot=alpha`);
    const file = await waitFor(() => existsSync(join(downloads, "alpha")) && readdirSync(join(downloads, "alpha")).find((n) => n.includes("fixture")));
    const dlEvents = states.filter(([t]) => t === "crane-desktop:bot-view-download").map(([, d]) => d.state);
    check("download_per_bot_folder", typeof file === "string" && file.endsWith("fixture report.txt") && !/[\\/]/.test(file) && !existsSync(join(downloads, "beta")), { file, dlEvents });

    // 8. Renderer crash -> error state -> remount recovers, cookies persist.
    states.length = 0;
    wcOf("alpha").forcefullyCrashRenderer();
    const crashed = await waitFor(() => states.find(([t, s]) => t === "crane-desktop:bot-view-state" && s.botId === "alpha" && s.status === "error"));
    const reloadRefused = mgr.reload("alpha") === false;
    states.length = 0;
    await mgr.mount({ botId: "alpha", url: `${base}/echo?bot=alpha`, bounds }, proxyOf(p1));
    await ready("alpha");
    const afterCrash = await text("alpha", "#c");
    check("crash_recovery_same_partition", Boolean(crashed) && reloadRefused && afterCrash.includes("who=alpha") && !afterCrash.includes("beta"), afterCrash);

    // 9. LRU recycle -> re-enter: same partition, no cross-bot leakage.
    await mgr.mount({ botId: "beta", url: `${base}/echo?bot=beta`, bounds }, proxyOf(p2));
    await ready("beta");
    const oldAlpha = wcOf("alpha");
    mgr.hibernate("alpha", true);
    states.length = 0;
    await mgr.mount({ botId: "alpha", url: `${base}/echo?bot=alpha2`, bounds }, proxyOf(p1));
    await ready("alpha");
    const reentered = await text("alpha", "#c");
    const reenteredVia = await text("alpha", "#via");
    check("recycle_reenter_isolated", oldAlpha.isDestroyed() && reentered.includes("who=alpha") && !reentered.includes("beta") && reenteredVia === "P1", { reentered, reenteredVia });

    // 10. Dispose closes every Bot WebContents.
    const all = [...mgr.views.values()].map((r) => r.view.webContents);
    mgr.disposeAll();
    await sleep(300);
    check("dispose_closes_all", all.every((wc) => wc.isDestroyed()), all.length);

    exitCode = Object.values(results).every((r) => r.ok) ? 0 : 1;
  } catch (error) {
    check("unexpected_error", false, String(error?.stack ?? error));
  } finally {
    console.log(`BOT_ISOLATION_SMOKE ${JSON.stringify({ pass: exitCode === 0, results })}`);
    site.server.close(); p1.server.close(); p2.server.close();
    app.exit(exitCode);
  }
});

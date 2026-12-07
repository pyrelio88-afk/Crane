import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const prompt = "Renderer recovery fixture";
const partial = "Recovered partial";
const answer = `${partial} and final result`;
const draft = "Unsent draft survives renderer restart";

export async function verifyRendererRecovery(window, request, getCorePid) {
  let requests = 0;
  let finish;
  const signal = AbortSignal.timeout(30_000);
  const model = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    for await (const chunk of req) void chunk;
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (delta, reason = null) => res.write(`data: ${JSON.stringify({
      model: "renderer-fixture", choices: [{ delta, finish_reason: reason }],
    })}\n\n`);
    event({ role: "assistant", content: partial });
    finish = () => {
      event({ content: answer.slice(partial.length) });
      event({}, "stop");
      res.end("data: [DONE]\n\n");
    };
  });

  const dom = (check) => window.webContents.executeJavaScript(`Boolean(${check})`);
  async function until(check, description) {
    while (!signal.aborted) {
      if (await check()) return;
      await delay(40);
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  try {
    await new Promise((ready) => model.listen(0, "127.0.0.1", ready));
    await request("/api/pool", "POST", {
      name: "Renderer fixture", protocol: "openai", defaultModel: "renderer-fixture",
      baseUrl: `http://127.0.0.1:${model.address().port}/v1`, keyOptional: true,
    });
    const { id } = await request("/api/roles/coder/sessions", "POST", { greet: false });
    assert.ok(id, "test session created");
    const path = `/api/roles/coder/sessions/${encodeURIComponent(id)}`;
    const eventsPath = `${path}/events?stream=0`;
    const origin = new URL(window.webContents.getURL()).origin;
    await window.webContents.executeJavaScript(`
      localStorage.setItem("crane_ui_mode", "code");
      localStorage.setItem("crane_code_thread", ${JSON.stringify(JSON.stringify(`coder/${id}`))});
      localStorage.setItem(${JSON.stringify(`crane_code_draft:coder/${id}`)}, ${JSON.stringify(JSON.stringify(draft))});
      true;
    `);
    await window.loadURL(origin);
    const selector = 'textarea[aria-label="开发指令"]';
    const composerReady = `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(draft)}`;
    await until(() => dom(composerReady), "selected thread and draft");
    const corePid = getCorePid();
    const rendererPid = window.webContents.getOSProcessId();
    assert.ok(corePid && rendererPid);
    await window.webContents.executeJavaScript(`
      void fetch(${JSON.stringify(`${path}/messages`)}, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + localStorage.getItem("crane_token") },
        body: ${JSON.stringify(JSON.stringify({ text: prompt, model: "renderer-fixture" }))},
      }).then((response) => response.text()).catch(() => {});
      true;
    `);
    await until(() => dom(`document.querySelector(".crane-transcript")?.textContent?.includes(${JSON.stringify(partial)})`), "initial streamed text");
    assert.equal(requests, 1);
    const gone = once(window.webContents, "render-process-gone", { signal });
    const reloaded = once(window.webContents, "did-finish-load", { signal });
    void reloaded.catch(() => {});
    window.webContents.forcefullyCrashRenderer();
    await gone;
    assert.equal(getCorePid(), corePid);
    assert.equal((await request(eventsPath)).running, true);

    await reloaded;
    await until(() => dom(`${composerReady} && document.querySelector(".crane-transcript")?.textContent?.includes(${JSON.stringify(partial)})`),
      "resumed stream with the original draft");
    assert.notEqual(window.webContents.getOSProcessId(), rendererPid);
    assert.equal(getCorePid(), corePid);
    finish();
    await until(() => dom(`document.querySelector(".crane-transcript")?.textContent?.includes(${JSON.stringify(answer)})`), "completed transcript");
    const { events } = await request(eventsPath);
    const matching = (type, text) => events.filter((event) => event.type === type && event.text === text).length;
    assert.equal(requests, 1);
    assert.equal(matching("user", prompt), 1);
    assert.equal(matching("assistant", answer), 1);
    assert.equal(events.filter((event) => event.type === "done" && event.status === "done").length, 1);
  } finally {
    model.closeAllConnections();
    await new Promise((closed) => model.close(closed));
  }
}

export async function verifyNativeViewLifecycle(views, getAppMetrics) {
  const page = createServer((request, response) => {
    if (request.url === "/unavailable") {
      response.destroy();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Crane lifecycle fixture</title><main>Local fixture</main>");
  });
  await new Promise((ready) => page.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${page.address().port}/`;
  const reports = [];
  const count = () => [...views.views.values()].filter((record) => record.mounted).length;
  const contents = (id) => views.views.get(id)?.view.webContents;
  const select = async (i) => {
    const botId = `native-smoke-${i}`;
    assert.equal((await views.mount({ botId, url, bounds: { x: 0, y: 80, width: 600, height: 420 } })).ok, true);
    const web = contents(botId);
    if (web.isLoading()) await once(web, "did-finish-load", { signal: AbortSignal.timeout(5000) });
    return web;
  };
  const memory = () => Math.round(getAppMetrics().filter((metric) => metric.type === "Tab")
    .reduce((sum, metric) => sum + metric.memory.workingSetSize, 0) / 1024);
  try {
    for (let i = 1; i <= 10; i++) {
      const web = await select(i);
      assert.equal(await web.executeJavaScript('localStorage.getItem("smoke-partition")'), null);
      await web.executeJavaScript(`localStorage.setItem("smoke-partition", "${i}"); document.cookie = "partition=${i}; path=/";`);
      if ([1, 5, 10].includes(i)) {
        assert.equal(count(), 1);
        reports.push({ residentViews: views.views.size, tabWorkingSetMiB: memory() });
      }
    }
    views.hideAll();
    assert.equal(count(), 0);
    for (const record of views.views.values()) record.lastUsedAt = Date.now() - 95_000;
    const reclaimed = Promise.all([...views.views.values()].map(({ view }) =>
      once(view.webContents, "destroyed", { signal: AbortSignal.timeout(5000) })));
    void reclaimed.catch(() => {});
    views.sweepWarmViews();
    await reclaimed;
    assert.equal(views.views.size, 0);
    for (let attempt = 0; attempt < 30; attempt++) {
      if (getAppMetrics().filter((metric) => metric.type === "Tab").length <= 1) break;
      await delay(50);
    }
    const afterIdle = { residentViews: views.views.size, tabWorkingSetMiB: memory() };
    const first = await select(1);
    assert.equal(await first.executeJavaScript('localStorage.getItem("smoke-partition")'), "1");
    assert.equal(await first.executeJavaScript("document.cookie"), "partition=1");
    const tenth = await select(10);
    assert.equal(await tenth.executeJavaScript('localStorage.getItem("smoke-partition")'), "10");
    assert.equal(await tenth.executeJavaScript("document.cookie"), "partition=10");
    assert.equal(await tenth.executeJavaScript(`
      window.smokeDraft = "unsaved";
      window.smokeBeforeUnload = (event) => { event.preventDefault(); event.returnValue = true; };
      addEventListener("beforeunload", window.smokeBeforeUnload);
      navigator.userActivation.hasBeenActive;
    `, true), true, "Chromium registered user activation for the unload guard");
    views.hideAll();
    const dirty = views.views.get("native-smoke-10");
    dirty.lastUsedAt = Date.now() - 95_000;
    const veto = once(tenth, "will-prevent-unload", { signal: AbortSignal.timeout(5000) });
    void veto.catch(() => {});
    views.sweepWarmViews();
    assert.equal(await select(10), tenth, "a remount during hibernation retains the page that vetoed unload");
    await veto;
    assert.equal(await tenth.executeJavaScript("window.smokeDraft"), "unsaved");
    await tenth.executeJavaScript('removeEventListener("beforeunload", window.smokeBeforeUnload);');
    views.hideAll();
    dirty.lastUsedAt = Date.now() - 95_000;
    const closed = once(tenth, "destroyed", { signal: AbortSignal.timeout(5000) });
    void closed.catch(() => {});
    views.sweepWarmViews();
    await closed;
    assert.equal(views.views.has("native-smoke-10"), false, "a page can be recovered after the guard is removed");

    const crashed = once(first, "render-process-gone", { signal: AbortSignal.timeout(5000) });
    first.forcefullyCrashRenderer();
    await crashed;
    const replacement = await select(1);
    assert.notEqual(replacement, first);
    assert.equal(await replacement.executeJavaScript("document.cookie"), "partition=1");

    const botId = "native-smoke-1";
    const loaded = () => once(replacement, "did-finish-load", { signal: AbortSignal.timeout(5000) });
    const record = views.views.get(botId);
    const secondPage = loaded();
    assert.equal(views.navigate(botId, `${url}second`), true);
    await secondPage;
    assert.equal(record.state.status, "ready");
    assert.equal(record.state.canGoBack, true);
    const back = loaded();
    assert.equal(views.history(botId, "back"), true);
    await back;
    assert.equal(record.state.canGoForward, true);
    const forward = loaded();
    assert.equal(views.history(botId, "forward"), true);
    await forward;
    const failed = once(replacement, "did-fail-load", { signal: AbortSignal.timeout(5000) });
    assert.equal(views.navigate(botId, `${url}unavailable`), true);
    await failed;
    assert.equal(record.state.status, "error");
    assert.equal(record.mounted, false, "failed web contents must uncover the workbench recovery control");
    const recovered = loaded();
    assert.equal(views.navigate(botId, url), true);
    await recovered;
    assert.equal(record.state.status, "ready");
    assert.equal(record.mounted, true);
    return { consecutive: reports, afterIdle, unloadVetoPreservedDraft: true, crashedViewRecovered: true,
      nativeNavigationRestored: true, nativeFailureUnmounted: true };
  } finally {
    views.hideAll();
    for (let i = 1; i <= 10; i++) views.hibernate(`native-smoke-${i}`, true);
    page.closeAllConnections();
    await new Promise((closed) => page.close(closed));
  }
}

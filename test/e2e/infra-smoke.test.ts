import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { withCranePage } from "./support/browser-harness.ts";
import { E2E_CONFIG } from "./support/config.ts";
import { REPO_ROOT, startCore } from "./support/core-harness.ts";
import { runElectronSmoke } from "./support/electron-harness.ts";
import { startMockLlm } from "./support/mock-llm.ts";
import { startMockProxy } from "./support/mock-proxy.ts";
import { currentPhase, phaseGate, testId } from "./support/phase-gate.ts";
import { assertFileNoCredentialLeaks, assertNoCredentialLeaks, scanForCredentialLeaks } from "./support/redaction-guard.ts";
import { createSandbox } from "./support/sandbox.ts";
import { SELECTORS } from "./support/selectors.ts";

test("[infra-smoke-01] sandbox isolates Windows/POSIX homes and cleans up cleanly", async () => {
  const sandbox = createSandbox("smoke-sandbox");
  const rootPath = sandbox.root;
  try {
    assert.equal(existsSync(sandbox.craneHome), true);
    assert.equal(existsSync(sandbox.appData), true);
    assert.equal(existsSync(sandbox.localAppData), true);
    assert.equal(existsSync(sandbox.xdgConfig), true);
    assert.equal(sandbox.env.CRANE_HOME, sandbox.craneHome);
    assert.equal(sandbox.env.CRANE_USER_HOME, sandbox.userHome);
    assert.equal(sandbox.env.USERPROFILE, sandbox.userHome);
    assert.equal(sandbox.env.HOME, sandbox.userHome);
    assert.equal(sandbox.env.APPDATA, sandbox.appData);
    assert.equal(sandbox.env.LOCALAPPDATA, sandbox.localAppData);
    assert.equal(sandbox.env.CRANE_NO_TERMINAL, "1");
    assert.ok(sandbox.env.PATH && sandbox.env.PATH.length > 0, "PATH must be preserved");
    const upperKeys = Object.keys(sandbox.env).map((k) => k.toUpperCase());
    assert.equal(new Set(upperKeys).size, upperKeys.length, "sandbox.env must not contain duplicate case-folded keys");
    if (process.platform === "win32") {
      assert.ok(
        (sandbox.env.SystemRoot ?? sandbox.env.SYSTEMROOT ?? "").length > 0,
        "SystemRoot must be preserved for Windows DPAPI",
      );
      const customEnv = sandbox.childEnv({ path: "C:\\custom", systemroot: undefined });
      assert.equal(customEnv.path, "C:\\custom");
      assert.equal("PATH" in customEnv, false);
      assert.equal("SystemRoot" in customEnv, false);
    }
  } finally {
    await sandbox.cleanup();
  }
  assert.equal(existsSync(rootPath), false, "sandbox.cleanup() should remove sandbox root");
});

test("[infra-smoke-02] core-harness spawns Core desktop server, authenticates, streams SSE, and shuts down", async () => {
  const sandbox = createSandbox("smoke-core");
  const core = await startCore({ sandbox, desktop: true });
  try {
    assert.ok(core.port > 0);
    const ping = await core.fetchJson<{ ok: boolean }>("/api/ping");
    assert.equal(ping.status, 200);
    assert.equal(ping.body.ok, true);

    const desktopAuth = await core.bootstrapDesktop();
    assert.ok(desktopAuth.token.startsWith("crd_"));

    const localAuth = await core.createLocalSession();
    assert.equal(localAuth.ok, true);
    assert.ok(localAuth.token.startsWith("crd_"));

    const ticketRes = await core.issueTicket(localAuth.token);
    assert.ok(ticketRes.ticket.length > 0);

    const sseEvents = await core.openSse("/api/events", {
      ticket: ticketRes.ticket,
      stopWhen: (ev) => ev.type === "ready" || ev.type === "snapshot" || typeof ev.type === "string",
    });
    assert.ok(sseEvents.length >= 1, "SSE should emit at least an initial event");

    // Verify chunk-split CRLF, leading-space preservation on multi-line data, and Last-Event-ID reconnect
    const seenLastEventIds: Array<string | undefined> = [];
    let sseReqCount = 0;
    const sseServer = createHttpServer((req, res) => {
      sseReqCount++;
      const rawLastId = req.headers["last-event-id"];
      seenLastEventIds.push(Array.isArray(rawLastId) ? rawLastId[0] : rawLastId);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (sseReqCount === 1) {
        res.write("id: 1\r\ndata: line-one\r");
        setTimeout(() => {
          res.write("\ndata:  indented\r\n\r");
          setTimeout(() => {
            res.write("\n");
            res.end();
          }, 5);
        }, 5);
      } else {
        res.end('id: 2\r\nevent: resumed\r\ndata: {"ok":true,\r\ndata: "count":2}\r\n\r\n');
      }
    });
    await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    const sseAddr = sseServer.address();
    assert.ok(sseAddr && typeof sseAddr !== "string");
    try {
      const resumedEvents = await core.openSse(`http://127.0.0.1:${sseAddr.port}/stream`, {
        reconnect: true,
        maxReconnects: 2,
        retryMs: 10,
        stopWhen: (ev) => ev._sseId === 2,
      });
      assert.deepEqual(seenLastEventIds, [undefined, "1"]);
      assert.equal(resumedEvents.length, 2);
      assert.equal(resumedEvents[0]._sseId, 1);
      assert.equal(resumedEvents[0].raw, "line-one\n indented");
      assert.equal(resumedEvents[1]._sseId, 2);
      assert.equal(resumedEvents[1]._sseEvent, "resumed");
      assert.equal(resumedEvents[1].ok, true);
      assert.equal(resumedEvents[1].count, 2);
    } finally {
      await new Promise<void>((resolve) => {
        sseServer.closeAllConnections?.();
        sseServer.close(() => resolve());
      });
    }

    await core.shutdown(desktopAuth.token);
    assert.equal(core.exited(), true);
  } finally {
    await core.kill();
    await sandbox.cleanup();
  }
});

test("[infra-smoke-03] mock-llm serves OpenAI chat/responses and Anthropic messages with request capture", async () => {
  const llm = await startMockLlm([
    { text: "hello-openai-json", json: true },
    { text: "hello-openai-sse", chunk: 6 },
    { text: "hello-responses-sse", chunk: 6 },
    { text: "hello-anthropic-sse", chunk: 6 },
  ]);

  try {
    const modelsRes = await fetch(`${llm.baseUrl}/models`);
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as { data: Array<{ id: string }> };
    assert.ok(modelsBody.data.length >= 1);

    const jsonChatRes = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-gpt-4o", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(jsonChatRes.status, 200);
    const jsonChat = (await jsonChatRes.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(jsonChat.choices[0].message.content, "hello-openai-json");

    const sseChatRes = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-gpt-4o", stream: true, messages: [{ role: "user", content: "stream" }] }),
    });
    assert.equal(sseChatRes.status, 200);
    const sseChatText = await sseChatRes.text();
    assert.ok(sseChatText.includes("hello-"));
    assert.ok(sseChatText.includes("data: [DONE]"));

    const responsesRes = await fetch(`${llm.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-gpt-4o", stream: true, store: false, input: "ping" }),
    });
    assert.equal(responsesRes.status, 200);
    const responsesText = await responsesRes.text();
    assert.ok(responsesText.includes("response.created"));
    assert.ok(responsesText.includes("response.output_text.delta"));
    assert.ok(responsesText.includes("response.completed"));

    const anthropicRes = await fetch(`${llm.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "mock-claude-sonnet", stream: true, max_tokens: 32, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(anthropicRes.status, 200);
    const anthropicText = await anthropicRes.text();
    assert.ok(anthropicText.includes("message_start"));
    assert.ok(anthropicText.includes("message_stop"));

    assert.equal(llm.requests.length, 5);

    llm.reset([
      { match: (req) => req.body?.model === "special-model", text: "matched-special", json: true },
      { text: "default-reply", json: true },
    ]);
    const nonMatchRes = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "other-model", stream: false, messages: [{ role: "user", content: "a" }] }),
    });
    assert.equal(nonMatchRes.status, 200);
    const nonMatchBody = (await nonMatchRes.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(nonMatchBody.choices[0].message.content, "default-reply");

    const matchRes = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "special-model", stream: false, messages: [{ role: "user", content: "b" }] }),
    });
    assert.equal(matchRes.status, 200);
    const matchBody = (await matchRes.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(matchBody.choices[0].message.content, "matched-special");

    const stickyRes = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "other-model", stream: false, messages: [{ role: "user", content: "c" }] }),
    });
    assert.equal(stickyRes.status, 200);
    const stickyBody = (await stickyRes.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(stickyBody.choices[0].message.content, "default-reply");
  } finally {
    await llm.close();
  }
});

test("[infra-smoke-04] mock-proxy forwards HTTP and CONNECT tunnels and enforces fail modes", async () => {
  const target = await startMockLlm([{ text: "via-proxy", json: true }]);
  const proxy = await startMockProxy();

  try {
    // Plain HTTP absolute-URI forwarding
    const httpViaProxy = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: proxy.port,
          path: `${target.baseUrl}/models`,
          method: "GET",
          headers: { host: `127.0.0.1:${target.port}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(httpViaProxy.status, 200);
    assert.ok(httpViaProxy.body.includes("mock-gpt-4o"));

    // CONNECT tunnel to target
    const connectStatus = await new Promise<string>((resolve, reject) => {
      const sock = netConnect(proxy.port, "127.0.0.1", () => {
        sock.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`);
      });
      sock.once("data", (chunk) => {
        const line = chunk.toString("utf8").split("\r\n")[0] ?? "";
        sock.destroy();
        resolve(line);
      });
      sock.on("error", reject);
    });
    assert.ok(connectStatus.includes("200"), `Expected 200 Connection Established, got ${connectStatus}`);

    // Post-handshake CONNECT upstream error must not inject a 502 HTTP response into tunnel stream
    const rstServer = createNetServer((sock) => {
      sock.once("data", () => {
        const s = sock as unknown as { resetAndDestroy?: () => void };
        if (typeof s.resetAndDestroy === "function") s.resetAndDestroy();
        else sock.destroy();
      });
    });
    await new Promise<void>((resolve) => rstServer.listen(0, "127.0.0.1", resolve));
    const rstAddr = rstServer.address();
    assert.ok(rstAddr && typeof rstAddr !== "string");
    try {
      const postHandshakePayload = await new Promise<string>((resolve, reject) => {
        const sock = netConnect(proxy.port, "127.0.0.1", () => {
          sock.write(`CONNECT 127.0.0.1:${rstAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${rstAddr.port}\r\n\r\n`);
        });
        let full = "";
        let sentPing = false;
        sock.on("data", (chunk) => {
          full += chunk.toString("utf8");
          if (!sentPing && full.includes("\r\n\r\n")) {
            sentPing = true;
            sock.write("PING\n");
          }
        });
        sock.on("end", () => resolve(full));
        sock.on("close", () => resolve(full));
        sock.on("error", () => resolve(full));
        setTimeout(() => {
          sock.destroy();
          reject(new Error("Timed out waiting for post-handshake tunnel close"));
        }, 5000).unref();
      });
      assert.ok(postHandshakePayload.startsWith("HTTP/1.1 200 Connection Established\r\n\r\n"));
      const afterHandshake = postHandshakePayload.slice("HTTP/1.1 200 Connection Established\r\n\r\n".length);
      assert.equal(afterHandshake.includes("502 Bad Gateway"), false);
      assert.equal(postHandshakePayload.match(/HTTP\/1\.1/g)?.length ?? 0, 1);
    } finally {
      await new Promise<void>((resolve) => rstServer.close(() => resolve()));
    }

    // Fail-closed 502 mode
    proxy.setFailMode("reject-502");
    const blockedRes = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: proxy.port,
          path: `${target.baseUrl}/models`,
          method: "GET",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(blockedRes, 502);
    assert.ok(proxy.events.some((ev) => ev.kind === "http" && ev.allowed));
    assert.ok(proxy.events.some((ev) => ev.kind === "connect" && ev.allowed));
    assert.ok(proxy.events.some((ev) => ev.kind === "http" && !ev.allowed));
  } finally {
    await proxy.close();
    await target.close();
  }
});

test("[infra-smoke-05] redaction-guard catches raw/encoded secrets and ignores redacted markers; phase-gate enforces phase", async (t) => {
  const sandbox = createSandbox("smoke-redact");
  try {
    const fakeSecret = "sk-ant-api03-testsecretvalue9876543210";
    assert.throws(() => assertNoCredentialLeaks({ msg: `leaked ${fakeSecret}` }, [fakeSecret]), /Credential leak detected/);
    assert.throws(
      () => assertNoCredentialLeaks(Buffer.from(fakeSecret, "utf8").toString("base64"), [fakeSecret]),
      /forbidden-value:base64/,
    );

    const safeFindings = scanForCredentialLeaks({ token: "«secret:anthropic:1a2b3c4d»" }, [fakeSecret]);
    assert.equal(safeFindings.length, 0);

    const safeJsonFindings = scanForCredentialLeaks(
      JSON.stringify({
        api_key: "«secret:openai:1a2b3c4d»",
        access_token: "«secret:anthropic:abcd1234»",
        refresh_token: "«secret:oauth:99887766»",
        secret: "<CRANE_GATEWAY_TOKEN>",
        password: "«secret:local:deadbeef»",
      }),
      [fakeSecret],
    );
    assert.deepEqual(safeJsonFindings, []);

    const partialLeakFindings = scanForCredentialLeaks(
      JSON.stringify({ api_key: "«secret:anthropic:1a2b3c4d»_leaked_suffix" }),
      [],
    );
    assert.ok(partialLeakFindings.some((f) => f.rule === "json-secret-field"));

    assert.throws(
      () => assertNoCredentialLeaks(JSON.stringify({ api_key: "unredacted-plain-key-12345" }), []),
      /json-secret-field/,
    );

    const strictFindings = scanForCredentialLeaks(
      JSON.stringify({ api_key: "<REDACTED>" }),
      [],
      { allowRedactedMarkers: false },
    );
    assert.ok(strictFindings.some((f) => f.rule === "json-secret-field"));

    const cleanFile = join(sandbox.root, "clean.log");
    writeFileSync(cleanFile, "INFO startup ok token=«secret:openai-style:abcd1234»\n", "utf8");
    assertFileNoCredentialLeaks(cleanFile, [fakeSecret]);

    const id = testId("F1", 1, 1, "sample");
    assert.equal(id, "[F1-T1-01] sample");
    assert.equal(phaseGate(currentPhase(), t, "current phase active"), true);
  } finally {
    await sandbox.cleanup();
  }
});

test("[infra-smoke-06] browser-harness renders UnifiedShell in ego-browser with zero pageErrors and saves screenshot in sandbox", async () => {
  const sandbox = createSandbox("smoke-browser");
  const core = await startCore({ sandbox });
  const shotDir = join(sandbox.root, "shots");
  mkdirSync(shotDir, { recursive: true });

  try {
    const run = await withCranePage<{
      wordmark: string;
      navVisible: boolean;
      sections: Array<string | null>;
      shotPath: string;
    }>(
      {
        baseUrl: core.baseUrl,
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        theme: "light",
        cleanStorage: true,
        screenshotsDir: shotDir,
      },
      `
        await page.waitForSelector(${JSON.stringify(SELECTORS.shell.wordmark)}, { state: "visible", timeout: 10000 });
        await page.waitForSelector(${JSON.stringify(SELECTORS.shell.navTrigger)}, { state: "visible", timeout: 10000 });
        const info = await page.evaluate((sel) => {
          const wordmark = document.querySelector(sel.shell.wordmark)?.textContent?.trim() ?? "";
          const navEl = document.querySelector(sel.shell.navTrigger);
          const navRect = navEl ? navEl.getBoundingClientRect() : null;
          const navVisible = Boolean(navRect && navRect.width > 0 && navRect.height > 0);
          const sections = [...document.querySelectorAll(".crane-shell-section")].map((el) => el.getAttribute("data-section"));
          return { wordmark, navVisible, sections };
        }, SELECTORS_JSON);
        const shotPath = await takeShot(page, "smoke-unified-shell.png");
        return { ...info, shotPath };
      `,
    );

    assert.equal(run.pageErrors.length, 0, `Unexpected pageErrors: ${JSON.stringify(run.pageErrors)}`);
    assert.equal(run.result.wordmark, E2E_CONFIG.appName);
    assert.equal(run.result.navVisible, true);
    assert.deepEqual(run.result.sections, ["bot", "code", "room", "loose"]);

    const shotFile = join(shotDir, "smoke-unified-shell.png");
    assert.equal(existsSync(shotFile), true, "Screenshot file should exist in sandbox");
    assert.ok(statSync(shotFile).size > 0, "Screenshot file should be non-empty");

    // Negative sub-check: default captureConsole must record both console.error and uncaught page exceptions
    const errRun = await withCranePage<string>(
      {
        baseUrl: core.baseUrl,
        cleanStorage: false,
      },
      `
        await page.evaluate(() => {
          console.warn("infra-smoke-warn-msg");
          console.error("infra-smoke-console-err");
          setTimeout(() => {
            throw new Error("infra-smoke-uncaught-err");
          }, 10);
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        return "negative-probe-done";
      `,
    );
    assert.equal(errRun.result, "negative-probe-done");
    assert.ok(
      errRun.consoleMessages.some(
        (m) => m.level === "warning" && String(m.text ?? m.message ?? "").includes("infra-smoke-warn-msg"),
      ),
      `Expected console.warn in consoleMessages, got ${JSON.stringify(errRun.consoleMessages)}`,
    );
    assert.ok(
      errRun.consoleMessages.some(
        (m) => m.level === "error" && String(m.text ?? m.message ?? "").includes("infra-smoke-console-err"),
      ),
      `Expected console.error in consoleMessages, got ${JSON.stringify(errRun.consoleMessages)}`,
    );
    assert.ok(
      errRun.pageErrors.some(
        (e) =>
          e.type === "console" &&
          e.level === "error" &&
          String(e.message ?? e.text ?? "").includes("infra-smoke-console-err"),
      ),
      `Expected console.error in pageErrors, got ${JSON.stringify(errRun.pageErrors)}`,
    );
    assert.ok(
      errRun.pageErrors.some(
        (e) => e.type === "pageerror" && String(e.message ?? e.text ?? "").includes("infra-smoke-uncaught-err"),
      ),
      `Expected uncaught exception in pageErrors, got ${JSON.stringify(errRun.pageErrors)}`,
    );
    assert.equal(
      errRun.pageErrors.some((e) => String(e.message ?? e.text ?? "").includes("infra-smoke-warn-msg")),
      false,
      "console.warn must not be classified as a pageError",
    );

    await assert.rejects(
      () =>
        withCranePage(
          { baseUrl: core.baseUrl, cleanStorage: false },
          `
            await page.evaluate(() => {
              console.error("infra-smoke-early-fail-err");
            });
            throw new Error("infra-smoke-script-abort");
          `,
        ),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /infra-smoke-script-abort/);
        assert.match(msg, /pageErrors:/);
        assert.match(msg, /infra-smoke-early-fail-err/);
        return true;
      },
    );
  } finally {
    await core.kill();
    await sandbox.cleanup();
  }
});

test("[infra-smoke-07] electron-harness executes CRANE_DESKTOP_SMOKE_TEST=1 cleanly with redacted desktop-app.log", async () => {
  const sandbox = createSandbox("smoke-electron");
  try {
    const res = await runElectronSmoke(sandbox);
    assert.equal(
      res.ok,
      true,
      `Electron smoke failed (exit=${res.exitCode})\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    );
    assert.ok(res.port !== null && res.port > 0, `Expected valid core port, got ${res.port}`);
    assert.match(res.stdout, /DESKTOP_SMOKE_OK\s+port=\d+\s+tls=(true|false)\s+renderer=unified-shell\s+navigation=ok/);
    assert.equal(existsSync(res.logPath), true, `Expected desktop-app.log at ${res.logPath}`);
    assertFileNoCredentialLeaks(res.logPath);
    assertNoCredentialLeaks(res.stdout);
    assertNoCredentialLeaks(res.stderr);
  } finally {
    await sandbox.cleanup();
  }
});

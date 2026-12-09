import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { createUnmaskTransformStream, MaskingSession, StreamingUnmasker } from "../src/gateway/masking.ts";
import { GatewayScheduler } from "../src/gateway/scheduler.ts";

describe("Gateway Masking, Scheduler, Local Gateway & M1/M2 APIs", () => {
  it("masks deterministically and unmasks across arbitrary 1-byte/multi-byte SSE chunks without dropping literal templates", async () => {
    const sess = new MaskingSession("fixed-test-salt");
    const secret = "sk-proj-TestSecretToken1234567890";
    const email = "alice.dev@example.com";
    const sample = `Reach ${email} using ${secret} and keep {{user_template}} untouched. Again ${email}.`;
    const masked = sess.maskText(sample);

    assert.ok(!masked.includes(email));
    assert.ok(!masked.includes(secret));
    assert.ok(masked.includes("{{user_template}}"));
    // Same raw email maps to same token within the session
    const emailMatches = masked.match(/\{\{EMAIL_[0-9a-z]+\}\}/g) ?? [];
    assert.equal(emailMatches.length, 2);
    assert.equal(emailMatches[0], emailMatches[1]);

    // Feed character by character through StreamingUnmasker
    const unmasker = new StreamingUnmasker(sess);
    let rebuilt = "";
    for (const ch of masked) rebuilt += unmasker.push(ch);
    rebuilt += unmasker.flush();
    assert.equal(rebuilt, sample);

    // Feed arbitrary chunks through TransformStream
    const rs = new ReadableStream<string>({
      start(c) {
        c.enqueue("Hello "); // normal prefix flushes immediately
        const tok = emailMatches[0];
        c.enqueue(tok.slice(0, 4));
        c.enqueue(tok.slice(4, 9));
        c.enqueue(tok.slice(9) + " & ");
        c.enqueue("{{not_closed and normal");
        c.close();
      },
    });
    const outChunks: string[] = [];
    const reader = rs.pipeThrough(createUnmaskTransformStream(sess)).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      outChunks.push(value);
    }
    assert.equal(outChunks.join(""), `Hello ${email} & {{not_closed and normal`);
  });

  it("auto-pauses checkIn tasks after 3 consecutive failures with notice and resumes cleanly", async () => {
    const home = mkdtempSync(join(tmpdir(), "crane-sched-"));
    try {
      const notices: string[] = [];
      let shouldFail = true;
      const sched = new GatewayScheduler(home, {
        random: () => 0.5,
        onPauseNotice: (t) => notices.push(t.taskId),
      });
      sched.register({
        taskId: "checkin:workbuddy",
        kind: "checkin",
        targetId: "workbuddy",
        intervalMs: 60_000,
        run: async () => (shouldFail ? { ok: false, message: "cookie expired" } : { ok: true, message: "checked in" }),
      }, 1000);

      await sched.triggerNow("checkin:workbuddy", 2000);
      await sched.triggerNow("checkin:workbuddy", 3000);
      assert.equal(sched.list()[0].paused, false);
      await sched.triggerNow("checkin:workbuddy", 4000);
      assert.equal(sched.list()[0].paused, true);
      assert.deepEqual(notices, ["checkin:workbuddy"]);

      // Due run skips paused task
      const skipped = await sched.runDueTasks(999_999_999);
      assert.equal(skipped.length, 0);

      // Resume clears pause and runs again
      shouldFail = false;
      sched.resume("checkin:workbuddy", 5000);
      const ran = await sched.runDueTasks(6000);
      assert.equal(ran.length, 1);
      assert.equal(ran[0].consecutiveFailures, 0);
      assert.equal(ran[0].paused, false);
      sched.stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("serves OpenAI Chat, Anthropic Messages, and OpenAI Responses over GatewayServer with masking and wires M1/M2 REST APIs", async () => {
    const home = mkdtempSync(join(tmpdir(), "crane-gw-e2e-"));
    const userHome = mkdtempSync(join(tmpdir(), "crane-userhome-"));
    const upstreamRequests: Array<{ path: string; body: any }> = [];

    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      upstreamRequests.push({ path: req.url ?? "", body });

      if (req.url === "/v1/chat/completions") {
        // Echo back the masked user text so we verify unmasking restores original email/key
        const lastMsg = body.messages?.[body.messages.length - 1]?.content ?? "";
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "Echo: " } }] })}\n\n`);
          // Split middle of masked string intentionally
          const mid = Math.floor(lastMsg.length / 2);
          res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: lastMsg.slice(0, mid) } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: lastMsg.slice(mid) } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "c1",
          choices: [{ index: 0, message: { role: "assistant", content: `Echo: ${lastMsg}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as any).port;

    const crane = new Crane({ home, userHome });
    let srv: ReturnType<typeof startServer> | undefined;
    try {
      crane.changePool((v) =>
        v.add({
          name: "Mock OpenAI",
          protocol: "openai",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          key: "sk-upstream-key-12345678",
          defaultModel: "gpt-test",
          models: ["gpt-test"],
        }),
      );

      srv = startServer(crane, { port: 0, host: "127.0.0.1", automations: false, channels: false });
      const { port, devices } = await srv;
      const token = devices.create("test-ui").token;
      const apiHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // Enable local gateway via REST API
      const gwPatch = await fetch(`http://127.0.0.1:${port}/api/gateway/config`, {
        method: "PATCH",
        headers: apiHeaders,
        body: JSON.stringify({ enabled: true, port: 0, maskingEnabled: true }),
      });
      assert.equal(gwPatch.status, 200);
      const gwStatus: any = await gwPatch.json();
      assert.equal(gwStatus.running, true);
      assert.ok(gwStatus.baseUrl?.startsWith("http://127.0.0.1:"));

      const rotRes = await fetch(`http://127.0.0.1:${port}/api/gateway/rotate-token`, { method: "POST", headers: apiHeaders });
      const { token: gwToken } = await rotRes.json() as any;

      const gwOrigin = gwStatus.baseUrl.replace(/\/v1$/, "");
      // Unauthorized gateway request rejected
      const unauth = await fetch(`${gwOrigin}/v1/models`);
      assert.equal(unauth.status, 401);

      const modelsRes = await fetch(`${gwOrigin}/v1/models`, { headers: { authorization: `Bearer ${gwToken}` } });
      assert.equal(modelsRes.status, 200);
      const modelsData: any = await modelsRes.json();
      assert.ok(modelsData.data.some((m: any) => m.id === "mock-openai/gpt-test"));

      // Streaming /v1/chat/completions masks outbound PII and restores inbound SSE chunks
      const chatRes = await fetch(`${gwOrigin}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${gwToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-openai/gpt-test",
          stream: true,
          messages: [{ role: "user", content: "Mail bob@acme.dev" }],
        }),
      });
      assert.equal(chatRes.status, 200);
      const sseText = await chatRes.text();
      assert.ok(sseText.includes("bob@acme.dev"));
      // Upstream saw masked placeholder, never raw email
      assert.ok(!JSON.stringify(upstreamRequests[0].body).includes("bob@acme.dev"));

      // Anthropic /v1/messages endpoint routes transparently to OpenAI provider
      const anthRes = await fetch(`${gwOrigin}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": gwToken, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-test", max_tokens: 64, messages: [{ role: "user", content: "Ping" }] }),
      });
      assert.equal(anthRes.status, 200);
      const anthBody: any = await anthRes.json();
      assert.equal(anthBody.type, "message");
      assert.equal(anthBody.content[0].text, "Echo: Ping");

      // OpenAI /v1/responses endpoint routes transparently too
      const respRes = await fetch(`${gwOrigin}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${gwToken}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-test", input: "HelloResp" }),
      });
      assert.equal(respRes.status, 200);
      const respBody: any = await respRes.json();
      assert.equal(respBody.output_text, "Echo: HelloResp");

      // Verify M1/M2 REST endpoints
      const instCreate = await fetch(`http://127.0.0.1:${port}/api/provider-instances`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ agent: "claude-code", purpose: "code", displayName: "Claude Secondary", provision: true, linkShared: false, poolTags: ["subagent-idle"] }),
      });
      assert.equal(instCreate.status, 201);
      const createdInst: any = await instCreate.json();

      const quotasRes = await fetch(`http://127.0.0.1:${port}/api/quotas/unified`, { headers: apiHeaders });
      assert.equal(quotasRes.status, 200);
      const qJson: any = await quotasRes.json();
      assert.ok(qJson.bars.some((b: any) => b.segments.some((s: any) => s.accountId === createdInst.id)));

      const catRes = await fetch(`http://127.0.0.1:${port}/api/plugins/catalog?kind=provider-auth`, { headers: apiHeaders });
      assert.equal(catRes.status, 200);
      const catJson: any = await catRes.json();
      assert.ok(catJson.items.some((p: any) => p.id === "opencode-kiro-auth"));
    } finally {
      if (srv) {
        const { server } = await srv;
        await new Promise<void>((r) => server.close(() => r()));
      }
      await crane.close();
      await new Promise<void>((r) => upstream.close(() => r()));
      rmSync(home, { recursive: true, force: true });
      rmSync(userHome, { recursive: true, force: true });
    }
  });
});

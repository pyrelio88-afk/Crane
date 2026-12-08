import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { AccountPool, classify } from "../accounts.ts";
import { HealthStore } from "../pool-health.ts";
import { makeProvider } from "../providers/index.ts";
import { anthropicUsage, openAIUsage, responsesUsage } from "./usage-out.ts";
import { LOCKED_CREDENTIALS, readSecrets, tryReadSecrets, writeSecrets } from "../security/secret-store.ts";
import { redactText, registerSecret } from "../security/redact.ts";
import { narrowErrorStatus } from "../http-status.ts";
import type { ProviderVault, VaultProvider } from "../vault.ts";
import { CREDENTIAL_ID_RE } from "../vault-pins.ts";
import type { UsageLedger } from "../usage.ts";
import type { ProviderInstanceStore } from "../provider-instances.ts";
import type { PluginHost } from "../plugins/host-worker.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import { DEFAULT_TIMEOUTS } from "../providers/sse.ts";
import { replyTimeoutField, replyTimeoutMs } from "../reply-timeout.ts";
import { HttpError, type AccountConfig, type Message, type ModelReply, type ModelRequest, type ToolSpec } from "../types.ts";
import { MaskingSession, StreamingUnmasker } from "./masking.ts";
import { cachedGatewayPool, gatewayCredId, noUsableCandidateError, orderGatewayCandidates, providerServes } from "./candidates.ts";
import { modelNotFoundError, writeGatewayError } from "./errors.ts";
import { presentedToken, presentsToken, rememberTokenFingerprint } from "./token.ts";
import { resolveMappedModel } from "../routing.ts";
import { anthropicRequestParams, anthropicStop, openAIRequestParams, paramCarriers } from "../providers/request-params.ts";

export interface AutoPickCandidate {
  providerId: string;
  model: string;
  priority?: number;
  /** iter-1203 P0-2: pin this member to one key / account of the channel; when it fails the next candidate answers. */
  credentialId?: string;
}

export interface AutoPickGroupConfig {
  id: string;
  name?: string;
  strategy: "idle-first" | "highest-quota" | "order" | "rotate";
  candidates: AutoPickCandidate[];
}

export interface GatewayConfig {
  enabled: boolean;
  port: number;
  maskingEnabled: boolean;
  autoPickGroups: AutoPickGroupConfig[];
  /** sha256 of the current gateway token (never the token): lets a locked store still tell its own client from a stranger. */
  tokenFp?: string;
  /** QA1 NT-F7 (optional): whole-reply time limit in ms for gateway requests (60 s..4 h). Unset: the default 600 s. */
  replyTimeoutMs?: number;
}

export interface GatewayStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  actualPort: number | null;
  baseUrl: string | null;
  maskingEnabled: boolean;
  autoPickGroups: AutoPickGroupConfig[];
  tokenHint: string | null;
  replyTimeoutMs: number;
}

const GATEWAY_TOKEN_SECRET_KEY = "__crane_gateway_token__";
const DEFAULT_PORT = 7790;
const GROUP_STRATEGIES = new Set(["idle-first", "highest-quota", "order", "rotate"]);

function isRouteGroup(value: unknown): value is AutoPickGroupConfig {
  if (!value || typeof value !== "object") return false;
  const group = value as Partial<AutoPickGroupConfig>;
  return typeof group.id === "string" && Boolean(group.id.trim())
    && typeof group.strategy === "string" && GROUP_STRATEGIES.has(group.strategy)
    && Array.isArray(group.candidates) && group.candidates.every((candidate) => candidate
      && typeof candidate.providerId === "string" && Boolean(candidate.providerId.trim())
      && typeof candidate.model === "string" && Boolean(candidate.model.trim())
      && (candidate.priority === undefined || Number.isFinite(candidate.priority))
      && (candidate.credentialId === undefined || (typeof candidate.credentialId === "string" && CREDENTIAL_ID_RE.test(candidate.credentialId))));
}

function textContent(value: unknown, types: string[] = ["text"], separator = ""): string | null {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || value.some((part) => !part || typeof part.text !== "string" || (part.type !== undefined && !types.includes(part.type)))) return null;
  return value.map((part) => part.text).join(separator);
}

function unsupported(res: ServerResponse, message: string, anthropic = false) {
  res.writeHead(501, { "content-type": "application/json" });
  res.end(JSON.stringify({ ...(anthropic ? { type: "error" } : {}), error: { type: anthropic ? "invalid_request_error" : "unsupported_request", message } }));
}

function disconnectSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const ac = new AbortController();
  req.once("aborted", () => ac.abort());
  res.once("close", () => { if (!res.writableEnded) ac.abort(); });
  if (res.destroyed) ac.abort();
  return ac.signal;
}

function streamFailure(res: ServerResponse, error: unknown, write: (message: string) => void): null {
  if (!res.headersSent && !res.destroyed) throw error;
  if (!res.destroyed && !res.writableEnded) {
    write(redactText(error instanceof Error ? error.message : String(error)));
    res.end();
  }
  return null;
}

export class GatewayServer {
  readonly home: string;
  readonly configFile: string;
  readonly secretsFile: string;
  private vault: ProviderVault;
  private instances?: ProviderInstanceStore;
  private ledger?: UsageLedger;
  private pluginRegistry?: PluginRegistry;
  private pluginHost?: PluginHost;
  private server: Server | null = null;
  /** Account health shared across gateway requests (was a fresh pool per request, so cooling keys were retried first every time). */
  private sharedPools = new Map<string, AccountPool>();
  private actualPort: number | null = null;
  private config: GatewayConfig;

  constructor(
    home: string,
    deps: {
      vault: ProviderVault;
      instances?: ProviderInstanceStore;
      ledger?: UsageLedger;
      pluginRegistry?: PluginRegistry;
      pluginHost?: PluginHost;
    },
  ) {
    this.home = home;
    this.configFile = join(home, "gateway.json");
    this.secretsFile = join(home, "secrets", "keys.json");
    this.vault = deps.vault;
    this.instances = deps.instances;
    this.ledger = deps.ledger;
    this.pluginRegistry = deps.pluginRegistry;
    this.pluginHost = deps.pluginHost;
    this.config = this.loadConfig();
  }

  private loadConfig(): GatewayConfig {
    const def: GatewayConfig = { enabled: false, port: DEFAULT_PORT, maskingEnabled: true, autoPickGroups: [] };
    if (!existsSync(this.configFile)) return def;
    try {
      const raw = JSON.parse(readFileSync(this.configFile, "utf8"));
      return {
        enabled: raw?.enabled === true,
        port: Number.isInteger(raw?.port) && raw.port >= 0 && raw.port <= 65535 ? raw.port : DEFAULT_PORT,
        maskingEnabled: raw?.maskingEnabled !== false,
        autoPickGroups: Array.isArray(raw?.autoPickGroups) ? raw.autoPickGroups.filter(isRouteGroup) : [],
        ...(typeof raw?.tokenFp === "string" && /^[0-9a-f]{64}$/.test(raw.tokenFp) ? { tokenFp: raw.tokenFp } : {}),
        ...(replyTimeoutMs(raw?.replyTimeoutMs) ? { replyTimeoutMs: raw.replyTimeoutMs } : {}),
      };
    } catch {
      return def;
    }
  }

  private saveConfig() {
    mkdirSync(dirname(this.configFile), { recursive: true, mode: 0o700 });
    writeJsonAtomic(this.configFile, { version: 1, ...this.config }, 0o600);
  }

  ensureToken(): string {
    const { secrets, locked } = tryReadSecrets(this.secretsFile);
    // Never mint a token over an undecryptable store: callers get a clear auth error instead of a 500.
    if (locked) throw Object.assign(new Error(`Gateway token unavailable: ${LOCKED_CREDENTIALS}`), { status: 401, code: "credentials_locked" });
    const existing = secrets[GATEWAY_TOKEN_SECRET_KEY];
    if (existing && existing.length >= 16) return this.rememberTokenFp(existing);
    const token = `crg_${randomBytes(24).toString("base64url")}`;
    secrets[GATEWAY_TOKEN_SECRET_KEY] = token;
    writeSecrets(this.secretsFile, secrets);
    return this.rememberTokenFp(token);
  }

  private rememberTokenFp(token: string): string {
    registerSecret(token, "gateway"); // kept out of logs and memory even without the crg_ rule (BC-28)
    rememberTokenFingerprint(this.config, token, () => this.saveConfig());
    return token;
  }

  rotateToken(): { token: string; hint: string } {
    const { secrets, locked } = tryReadSecrets(this.secretsFile);
    if (locked) throw Object.assign(new Error(`Gateway token unavailable: ${LOCKED_CREDENTIALS}`), { status: 409, code: "credentials_locked" });
    const token = `crg_${randomBytes(24).toString("base64url")}`;
    secrets[GATEWAY_TOKEN_SECRET_KEY] = token;
    writeSecrets(this.secretsFile, secrets);
    this.rememberTokenFp(token);
    return { token, hint: token.slice(-4) };
  }

  private verifyToken(req: IncomingMessage): boolean {
    const expected = this.ensureToken();
    const candidate = presentedToken(req);
    if (!candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  status(): GatewayStatus {
    let hint: string | null = null;
    try {
      const tok = readSecrets(this.secretsFile)[GATEWAY_TOKEN_SECRET_KEY];
      if (tok) hint = tok.slice(-4);
    } catch {}
    const port = this.actualPort ?? this.config.port;
    const running = !!this.server && this.actualPort !== null;
    return {
      enabled: this.config.enabled,
      running,
      port: this.config.port,
      actualPort: this.actualPort,
      baseUrl: running ? `http://127.0.0.1:${port}/v1` : null,
      maskingEnabled: this.config.maskingEnabled,
      autoPickGroups: structuredClone(this.config.autoPickGroups),
      tokenHint: hint,
      replyTimeoutMs: this.config.replyTimeoutMs ?? DEFAULT_TIMEOUTS.totalMs,
    };
  }

  async updateConfig(patch: Partial<GatewayConfig>): Promise<GatewayStatus> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw Object.assign(new Error("网关设置必须为对象"), { status: 400 });
    }
    if (patch.port !== undefined && (!Number.isInteger(patch.port) || patch.port < 0 || patch.port > 65535)) {
      throw Object.assign(new Error("gateway port must be an integer between 0 and 65535"), { status: 400 });
    }
    if (patch.autoPickGroups !== undefined && (!Array.isArray(patch.autoPickGroups) || !patch.autoPickGroups.every(isRouteGroup))) {
      throw Object.assign(new Error("路由组需要有效的名称、策略和候选渠道"), { status: 400 });
    }
    const replyMs = replyTimeoutField(patch.replyTimeoutMs, "replyTimeoutMs"); // QA1 NT-F7: null clears it
    const prevPort = this.config.port;
    if (patch.replyTimeoutMs === null) delete this.config.replyTimeoutMs; else if (replyMs) this.config.replyTimeoutMs = replyMs;
    if (typeof patch.enabled === "boolean") this.config.enabled = patch.enabled;
    if (patch.port !== undefined) this.config.port = patch.port;
    if (typeof patch.maskingEnabled === "boolean") this.config.maskingEnabled = patch.maskingEnabled;
    if (Array.isArray(patch.autoPickGroups)) {
      this.config.autoPickGroups = patch.autoPickGroups;
    }
    this.saveConfig();

    if (this.config.enabled) {
      if (!this.server || prevPort !== this.config.port) {
        await this.stop();
        await this.start();
      }
    } else {
      await this.stop();
    }
    return this.status();
  }

  cliSnippet(agent: "claude" | "codex" | "gemini" | "opencode" = "claude", coreOrigin?: string) {
    const st = this.status();
    const base = st.running ? `http://127.0.0.1:${st.actualPort}` : coreOrigin ?? `http://127.0.0.1:${st.port}`;
    const placeholder = st.tokenHint ? `<CRANE_GATEWAY_TOKEN_ENDING_${st.tokenHint}>` : "<CRANE_GATEWAY_TOKEN>";
    if (agent === "claude") {
      return {
        agent,
        baseUrl: base,
        bash: `export ANTHROPIC_BASE_URL="${base}"\nexport ANTHROPIC_API_KEY="${placeholder}"`,
        powershell: `$env:ANTHROPIC_BASE_URL="${base}"\n$env:ANTHROPIC_API_KEY="${placeholder}"`,
      };
    }
    if (agent === "gemini") {
      return {
        agent,
        baseUrl: `${base}/v1`,
        bash: `export GEMINI_API_BASE="${base}/v1"\nexport GEMINI_API_KEY="${placeholder}"`,
        powershell: `$env:GEMINI_API_BASE="${base}/v1"\n$env:GEMINI_API_KEY="${placeholder}"`,
      };
    }
    if (agent === "opencode") {
      return {
        agent,
        baseUrl: `${base}/v1`,
        bash: `export OPENAI_BASE_URL="${base}/v1"\nexport OPENAI_API_KEY="${placeholder}"\n# opencode.jsonc -> provider.openai.options.baseURL = "${base}/v1"`,
        powershell: `$env:OPENAI_BASE_URL="${base}/v1"\n$env:OPENAI_API_KEY="${placeholder}"\n# opencode.jsonc -> provider.openai.options.baseURL = "${base}/v1"`,
      };
    }
    return {
      agent,
      baseUrl: `${base}/v1`,
      bash: `export OPENAI_BASE_URL="${base}/v1"\nexport OPENAI_API_KEY="${placeholder}"`,
      powershell: `$env:OPENAI_BASE_URL="${base}/v1"\n$env:OPENAI_API_KEY="${placeholder}"`,
    };
  }

  supportsProvider(provider: VaultProvider): boolean {
    return provider.enabled && !provider.owner && provider.purpose !== "bot" && !this.vault.isRetiredGateway(provider); // 本地网关属于 Code
  }

  private nativeProviders() {
    return this.vault.list().filter((provider) => this.supportsProvider(provider));
  }

  private collectModels(): Array<{ id: string; object: string; owned_by: string }> {
    const providers = this.nativeProviders();
    const providerIds = new Set(providers.map((provider) => provider.id));
    const seen = new Set<string>();
    const out: Array<{ id: string; object: string; owned_by: string }> = [];
    const add = (id: string, owner: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ id, object: "model", owned_by: owner });
    };

    add("auto", "crane-autopick");
    add("auto/default", "crane-autopick");
    for (const g of this.config.autoPickGroups) {
      if (g.candidates.some((candidate) => providerIds.has(candidate.providerId))) add(`auto:${g.id}`, "crane-autopick");
    }
    for (const [id, group] of Object.entries(this.vault.foundModelGroups())) {
      if (group.members.some((member) => providerIds.has(member.split("/", 1)[0]))) add(`group/${id}`, "crane-group");
    }
    for (const p of providers) {
      for (const m of p.models) add(`${p.id}/${m}`, p.id);
      if (p.defaultModel) add(`${p.id}/${p.defaultModel}`, p.id);
      for (const m of p.models) add(m, p.id);
      if (p.defaultModel) add(p.defaultModel, p.id);
    }
    // Provider-instance models (`<instance>/<model>`) are not listed: the gateway has no route for them (BC-02 / RL1-05).
    if (this.pluginRegistry) {
      const linkedPlugins = new Set<string>();
      const sharedPlugins = new Set<string>();
      for (const provider of this.vault.list()) {
        for (const account of provider.accounts ?? []) {
          if (!account.plugin) continue;
          linkedPlugins.add(account.plugin.id);
          if (account.enabled && providerIds.has(provider.id)) sharedPlugins.add(account.plugin.id);
        }
      }
      for (const plug of this.pluginRegistry.listInstalled({ kind: "provider-auth", enabledOnly: true })) {
        if (linkedPlugins.has(plug.id) && !sharedPlugins.has(plug.id)) continue;
        if (plug.models?.length) {
          for (const m of plug.models) {
            add(`plugin:${plug.id}/${m}`, plug.id);
            // Only ids the router can serve (BC-02 / RL1-05): `<provider>/<model>` needs that provider, a bare id a provider declaring it.
            if (plug.providerId && providerIds.has(plug.providerId)) add(`${plug.providerId}/${m}`, plug.providerId);
            if (providers.some((p) => providerServes(p, m))) add(m, plug.providerId || plug.id);
          }
        } else {
          add(`plugin:${plug.id}/default`, plug.id);
        }
      }
    }
    return out;
  }

  private resolveCandidates(requestedModel: string, plugin?: { id: string; model: string }): { resolvedModel: string; candidates: Array<{ cfg: AccountConfig; model: string }> } {
    const out: Array<{ cfg: AccountConfig; model: string }> = [];
    const providers = this.nativeProviders();

    if (plugin) {
      for (const provider of providers) {
        if (!provider.accounts?.some((account) => account.plugin?.id === plugin.id)) continue;
        for (const slot of this.vault.expand({ id: `gw.${provider.id}`, use: provider.id, model: plugin.model })) {
          if (slot.pluginAccount?.id === plugin.id) out.push({ cfg: slot, model: plugin.model });
        }
      }
      return { resolvedModel: plugin.model, candidates: out };
    }

    // 0. Smart default `auto` / `auto/default` / `auto:default` across Crane's entire enabled shared pool
    if (requestedModel === "auto" || requestedModel === "auto/default" || requestedModel === "auto:default") {
      const ordered = [...providers.filter((p) => p.useFirst), ...providers.filter((p) => !p.useFirst)];
      for (const p of ordered) {
        const m = p.defaultModel ?? p.models[0];
        if (!m) continue;
        for (const slot of this.vault.expand({ id: `gw.${p.id}`, use: p.id, model: m })) {
          out.push({ cfg: slot, model: m });
        }
      }
      return { resolvedModel: out[0]?.model ?? "default", candidates: out };
    }

    // 1. Explicit Auto-Pick virtual group `auto:<id>`
    if (requestedModel.startsWith("auto:")) {
      const gid = requestedModel.slice(5);
      const grp = this.config.autoPickGroups.find((g) => g.id === gid);
      if (grp) {
        for (const c of grp.candidates) {
          const p = providers.find((x) => x.id === c.providerId);
          if (!p) continue;
          const pin = c.credentialId ? { id: `gw.${p.id}.pin`, credentials: [c.credentialId] } : { id: `gw.${p.id}` };
          for (const slot of this.vault.expand({ ...pin, use: p.id, model: c.model, priority: c.priority ?? 0 })) {
            out.push({ cfg: slot, model: c.model });
          }
        }
        return { resolvedModel: grp.candidates[0]?.model ?? requestedModel, candidates: out };
      }
      return { resolvedModel: requestedModel, candidates: [] };
    }

    // 2. Explicit `providerId/model` or `group/<id>`
    const slash = requestedModel.indexOf("/");
    if (slash > 0) {
      const pid = requestedModel.slice(0, slash);
      const m = requestedModel.slice(slash + 1);
      if (pid === "group") {
        const fg = this.vault.foundModelGroups()[m];
        if (fg) {
          for (const member of fg.members) {
            const cut = member.indexOf("/");
            const mp = providers.find((x) => x.id === member.slice(0, cut));
            const mm = member.slice(cut + 1);
            if (!mp) continue;
            for (const slot of this.vault.expand({ id: `gw.${mp.id}`, use: mp.id, model: mm })) {
              out.push({ cfg: slot, model: mm });
            }
          }
          return { resolvedModel: fg.name || m, candidates: out };
        }
        return { resolvedModel: requestedModel, candidates: [] };
      }
      const p = providers.find((x) => x.id === pid);
      if (p) {
        for (const slot of this.vault.expand({ id: `gw.${p.id}`, use: p.id, model: m })) {
          out.push({ cfg: slot, model: m });
        }
        return { resolvedModel: m, candidates: out };
      }
      if (this.vault.get(pid)) return { resolvedModel: m, candidates: [] };
    }

    // 3. Bare model id: only providers that explicitly declare it. No catch-all fallback — an unknown or mistyped id
    //    is a 404 model_not_found, never fanned out to every enabled provider (BC-02).
    for (const p of providers) {
      if (!providerServes(p, requestedModel)) continue;
      for (const slot of this.vault.expand({ id: `gw.${p.id}`, use: p.id, model: requestedModel })) {
        out.push({ cfg: slot, model: requestedModel });
      }
    }
    return { resolvedModel: requestedModel, candidates: out };
  }

  private async readJsonBody(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      total += c.length;
      if (total > 8_000_000) throw Object.assign(new Error("request body too large"), { status: 413 });
      chunks.push(c);
    }
    try { return total ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }
    catch { throw Object.assign(new Error("invalid JSON body"), { status: 400 }); }
  }

  private async applyGatewayMiddlewares(
    hook: "onRequest" | "onResponse",
    payload: Record<string, any>,
  ): Promise<Record<string, any>> {
    if (!this.pluginRegistry || !this.pluginHost) return payload;
    const mws = this.pluginRegistry.listInstalled({ kind: "gw-middleware", enabledOnly: true });
    let current = payload;
    for (const mw of mws) {
      try {
        const res = await this.pluginHost.invoke(mw.id, hook, [current], { timeoutMs: 5_000 });
        if (res && typeof res === "object" && !Array.isArray(res)) {
          current = { ...current, ...res };
        }
      } catch (e: any) {
        if (e?.status !== 501) {
          // Ignore unimplemented hook, surface explicit rejection if status >= 400
          if (typeof e?.status === "number" && e.status >= 400) throw Object.assign(e, narrowErrorStatus(e.status)); // BC-01
        }
      }
    }
    return current;
  }

  private async runCompletion(
    model: string,
    system: string,
    messages: Message[],
    tools: ToolSpec[],
    opts: {
      temperature?: number;
      maxTokens?: number;
      params?: Pick<ModelRequest, "stop" | "topP" | "toolChoice">;
      maskSession?: MaskingSession;
      signal?: AbortSignal;
      onStreamStart?: () => void;
      onDelta?: (d: { type: "text" | "reasoning"; text: string }) => void;
    },
  ): Promise<ModelReply> {
    const reqHooked = await this.applyGatewayMiddlewares("onRequest", {
      model,
      system,
      messages,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
    });
    model = String(reqHooked.model ?? model);
    system = String(reqHooked.system ?? system);
    messages = Array.isArray(reqHooked.messages) ? reqHooked.messages : messages;

    const pluginRef = /^plugin:([^/]+)(?:\/(.+))?$/.exec(model);
    const pluginRoute = pluginRef ? { id: pluginRef[1], model: pluginRef[2] ?? "default" } : undefined;
    if (model.startsWith("plugin:") && !pluginRoute) throw new HttpError(404, "找不到该插件模型");
    const { resolvedModel, candidates } = this.resolveCandidates(model, pluginRoute);

    // Plugins registered without a Vault account retain their explicit gateway entry point.
    if (pluginRoute && !candidates.length && this.pluginHost && this.pluginRegistry
      && !this.vault.list().some((provider) => provider.accounts?.some((account) => account.plugin?.id === pluginRoute.id))) {
      const { id: pluginId, model: upstreamModel } = pluginRoute;
      const installed = this.pluginRegistry.getInstalled(pluginId);
      if (!installed?.enabled) throw new HttpError(404, "找不到已启用的插件");
      const accounts = this.pluginHost.listAccounts(pluginId);
      const maskedSystem = opts.maskSession ? opts.maskSession.maskText(system) : system;
      const maskedMsgs = opts.maskSession ? opts.maskSession.maskPayload(messages) : messages;
      const unmasker = opts.maskSession ? new StreamingUnmasker(opts.maskSession) : undefined;
      let started = false;
      let streamedText = "";

      const reply = await this.pluginHost.invokeStream(
        pluginId,
        "translateAndFetch",
        [
          { baseUrl: installed.baseUrl, protocol: installed.wireProtocol },
          // RB2 review S-3: stop / topP / toolChoice ride along on the plugin path too, as on every other route.
          { model: upstreamModel, system: maskedSystem, messages: maskedMsgs, tools, temperature: opts.temperature, maxTokens: opts.maxTokens, ...opts.params },
        ],
        {
          ...(accounts[0] ? { accountHandle: accounts[0].handle } : {}),
          onDelta: opts.onDelta
            ? (d) => {
                if (!started) {
                  started = true;
                  opts.onStreamStart?.();
                }
                const chunk = unmasker && d.type === "text" ? unmasker.push(d.text) : d.text;
                if (d.type === "text") streamedText += chunk;
                if (chunk) opts.onDelta!({ type: d.type, text: chunk });
              }
            : undefined,
        },
      );
      if (unmasker && opts.onDelta) {
        const tail = unmasker.flush();
        if (tail) {
          streamedText += tail;
          opts.onDelta({ type: "text", text: tail });
        }
      }
      const rawText = typeof reply?.text === "string" && reply.text
        ? reply.text
        : typeof reply?.body?.choices?.[0]?.message?.content === "string"
          ? reply.body.choices[0].message.content
          : streamedText || JSON.stringify(reply?.body ?? reply);
      const finalText = streamedText || (opts.maskSession ? opts.maskSession.unmaskText(rawText) : rawText);
      if (!started && opts.onDelta) {
        opts.onStreamStart?.();
        if (finalText) opts.onDelta({ type: "text", text: finalText });
      }
      const outReply: ModelReply = { text: finalText, toolCalls: [], stop: "end" };
      const resHooked = await this.applyGatewayMiddlewares("onResponse", { model, reply: outReply });
      return (resHooked.reply as ModelReply) ?? outReply;
    }

    if (!candidates.length) {
      throw modelNotFoundError(model);
    }

    const pool = cachedGatewayPool(this.sharedPools, candidates, () => new AccountPool(candidates.map((c) => c.cfg), {
      // iter-1203 P0-5: the gateway reads and writes the same credential health as roles and bots.
      health: HealthStore.forStateDir(join(this.home, "state")),
      ...(this.pluginHost
        ? { runPlugin: (pid, handle, req, onDelta) => this.pluginHost!.completeAccount(pid, handle, req, onDelta) }
        : {}),
    }));
    const stateOf = (id: string) => pool.slots.find((s) => s.cfg.id === id);
    const { ordered: open, blocked } = orderGatewayCandidates(candidates, (id) => stateOf(id)?.st, Date.now());
    // Refused before any request (unreadable 1:1 proxy, RL1 R-1): recorded as config failures, never sent, no penalty.
    for (const { candidate: c, reason } of blocked) {
      this.ledger?.record("gateway", { accountId: c.cfg.id, provider: c.cfg.provider, model: c.model, latencyMs: 0, status: "config", message: reason });
    }
    // Fresh cfg (current key/baseUrl) is used for the call; the shared pool only carries health state.
    const usable = open.map((c) => ({ slot: { cfg: c.cfg }, targetModel: c.model }));
    if (!usable.length) {
      throw noUsableCandidateError(model, blocked);
    }
    // RB2 review S-3: a candidate whose wire cannot carry a requested parameter is skipped, never sent without it.
    const ordered = paramCarriers(usable, opts.params);

    const maskedSystem = opts.maskSession ? opts.maskSession.maskText(system) : system;
    const maskedMessages = opts.maskSession ? opts.maskSession.maskPayload(messages) : messages;

    let lastErr: unknown;
    let streamStarted = false;
    const uncertainKeys = new Set<string>(); // NT-F5 (BC-15): a key whose request may have run is not re-sent via another channel
    for (const { slot, targetModel: candModel } of ordered) {
      const candFp = gatewayCredId(slot.cfg); if (candFp && uncertainKeys.has(candFp)) continue;
      const unmasker = opts.maskSession ? new StreamingUnmasker(opts.maskSession) : undefined;
      let streamed = false;
      let ttft: number | undefined;
      const t0 = Date.now();
      try {
        const pluginAcc = (slot.cfg as any).pluginAccount as { id: string; handle: string } | undefined;
        const reqModel = candModel || slot.cfg.model || resolvedModel;
        const targetModel = resolveMappedModel(reqModel, slot.cfg.modelMap);
        const deltaProxy = opts.onDelta
          ? (d: { type: "text" | "reasoning"; text: string }) => {
              if (!streamStarted) {
                streamStarted = true;
                opts.onStreamStart?.();
              }
              if (!streamed) ttft = Date.now() - t0;
              streamed = true;
              const chunk = unmasker && d.type === "text" ? unmasker.push(d.text) : d.text;
              if (chunk) opts.onDelta!({ type: d.type, text: chunk });
            }
          : undefined;
        const modelReq = {
          model: targetModel,
          system: maskedSystem,
          messages: maskedMessages,
          tools,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens,
          ...opts.params,
          signal: opts.signal,
          ...(this.config.replyTimeoutMs ? { timeouts: { totalMs: this.config.replyTimeoutMs } } : {}), // QA1 NT-F7
        };
        let reply: ModelReply;
        if (pluginAcc) {
          if (!this.pluginHost) throw Object.assign(new Error("Plugin host unavailable"), { status: 503 });
          reply = await this.pluginHost.completeAccount(pluginAcc.id, pluginAcc.handle, modelReq, deltaProxy);
        } else {
          const key = pool.resolveKey(slot.cfg);
          const provider = makeProvider(slot.cfg, key);
          reply = await provider.complete(modelReq, deltaProxy);
        }
        if (!streamStarted && opts.onDelta) {
          streamStarted = true;
          opts.onStreamStart?.();
        }
        if (unmasker && opts.onDelta) {
          const tail = unmasker.flush();
          if (tail) opts.onDelta({ type: "text", text: tail });
        }
        const restoredText = opts.maskSession ? opts.maskSession.unmaskText(reply.text) : reply.text;
        const ttftMs = reply.ttftMs ?? ttft;
        const mappedModel = reqModel && reqModel !== targetModel ? targetModel : undefined;
        this.ledger?.record("gateway", {
          accountId: slot.cfg.id,
          keyFp: slot.cfg.poolKey ?? (pluginAcc ? pluginAcc.handle.slice(0, 12) : undefined),
          provider: slot.cfg.provider,
          model: reqModel,
          ...(mappedModel ? { mappedModel } : {}),
          ...(reply.servedModel && reply.servedModel !== targetModel ? { servedModel: reply.servedModel } : {}),
          usage: reply.usage,
          latencyMs: Date.now() - t0,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          status: "ok",
        });
        const okState = stateOf(slot.cfg.id);
        if (okState) { pool.succeed(okState, ttftMs, candModel); pool.health.save(); }
        const outReply: ModelReply = { ...reply, text: restoredText };
        const resHooked = await this.applyGatewayMiddlewares("onResponse", { model: targetModel, reply: outReply });
        return (resHooked.reply as ModelReply) ?? outReply;
      } catch (e) {
        lastErr = e;
        // Same failover policy as AccountPool: only explicit pre-acceptance rejections move to the next key.
        // Bad requests go back to the caller as-is; an accepted-then-lost reply is never re-sent (no double delivery).
        const c = classify(e);
        const uncertain = e instanceof HttpError && e.uncertain === true && !opts.signal?.aborted; if (uncertain && candFp) uncertainKeys.add(candFp);
        this.ledger?.record("gateway", {
          accountId: slot.cfg.id, provider: slot.cfg.provider, model: candModel, latencyMs: Date.now() - t0, status: c.kind,
          httpStatus: c.status, message: c.message.slice(0, 300), ...(uncertain ? { outcome: "uncertain" as const }
            : !opts.signal?.aborted && ((e instanceof HttpError && e.accepted) || streamed) ? { outcome: "accepted" as const } : {}), // QA1 NT-F8
        });
        if ((e instanceof HttpError && e.accepted) || streamed) {
          // Outcome unknown: the upstream accepted (and may have run) the request. 502 + explicit marker, never re-sent.
          throw Object.assign(new Error(`upstream accepted the request but the reply was lost or corrupt; outcome unknown, not re-sent (no double delivery): ${c.message}`),
            { status: 502, outcome: "unknown" });
        }
        if (opts.signal?.aborted || c.kind === "aborted" || c.kind === "bad_request") throw e;
        const failState = stateOf(slot.cfg.id);
        if (failState) { pool.penalize(failState, candModel, c, gatewayCredId(slot.cfg), t0); pool.health.save(); } // the disable lifts when credentials change (BC-03)
      }
    }
    throw lastErr ?? new Error("Gateway upstream failed");
  }

  /** Lift health state (rests, auth disables, model marks) of the shared gateway pools' slots — all, or those `match` picks (BC-03/BC-04). */
  resetPools(match?: (cfg: AccountConfig) => boolean): void {
    for (const pool of this.sharedPools.values()) {
      for (const slot of pool.slots) if (!match || match(slot.cfg)) pool.reset(slot.cfg.id);
    }
  }

  /** `/v1/*` on either port. An unknown model answers 404 model_not_found in the route's error shape here (BC-02). */
  public async handleHttpRequest(req: IncomingMessage, res: ServerResponse, opts: { preAuthorized?: boolean } = {}): Promise<void> {
    try { await this.routeHttpRequest(req, res, opts); }
    catch (e) {
      if (res.headersSent) throw e; // LV-R07: main port too answers a failed `/v1/*` in its route's shape (upstream 401/403 → 502)
      writeGatewayError(res, e, req.url ?? "");
    }
  }

  private async routeHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    opts: { preAuthorized?: boolean },
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    let verified = !!opts.preAuthorized;
    if (!verified) {
      try { verified = this.verifyToken(req); }
      catch (e: any) {
        if (e?.code !== "credentials_locked") throw e;
        // The token cannot be checked now: only this gateway's own client learns why (RL1 N-7); others get the plain 401.
        if (presentsToken(req, this.config.tokenFp)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: e.message, type: "auth_error", code: "credentials_locked" } }));
          return;
        }
      }
    }
    if (!verified) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid or missing gateway token", type: "auth_error" } }));
      return;
    }

    if (method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: this.collectModels() }));
      return;
    }

    if (method === "POST" && url.pathname === "/v1/chat/completions") {
      const body = await this.readJsonBody(req);
      const model = String(body?.model ?? "");
      if (!model) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model is required" } }));
        return;
      }
      const rawTools: ToolSpec[] = Array.isArray(body?.tools)
        ? body.tools
            .map((t: any) => {
              const fn = t?.function ?? t;
              return fn?.name
                ? ({
                    name: String(fn.name),
                    description: String(fn.description ?? ""),
                    risk: "read",
                    parameters: fn.parameters ?? { type: "object", properties: {} },
                    run: async () => "",
                  } as ToolSpec)
                : null;
            })
            .filter((t: ToolSpec | null): t is ToolSpec => Boolean(t))
        : [];
      const rawMsgs: any[] = (Array.isArray(body?.messages) ? body.messages : []).map((m: any) => ({ ...m, content: textContent(m?.content, ["text"], "\n") }));
      if (rawMsgs.some((m) => m.content === null)) return unsupported(res, "Chat Completions currently supports text content only");
      const systemRole = (m: { role?: string }) => m.role === "system" || m.role === "developer";
      const system = rawMsgs.filter(systemRole).map((m) => m.content).join("\n\n");
      const messages: Message[] = rawMsgs
        .filter((m) => !systemRole(m))
        .map((m) => ({
          role: m.role === "assistant" ? "assistant" : m.role === "tool" ? "tool" : "user",
          content: m.content,
          ...(m.tool_call_id ? { toolCallId: String(m.tool_call_id) } : {}),
          ...(Array.isArray(m.tool_calls)
            ? {
                toolCalls: m.tool_calls.map((tc: any, idx: number) => ({
                  id: String(tc?.id ?? `call_${idx}`),
                  name: String(tc?.function?.name ?? ""),
                  args: (() => {
                    try { return JSON.parse(tc?.function?.arguments || "{}"); } catch { return {}; }
                  })(),
                })),
              }
            : {}),
        }));
      const parsedParams = openAIRequestParams(body);
      if ("unsupported" in parsedParams) return unsupported(res, parsedParams.unsupported);
      const params = parsedParams.params;
      const maskSession = this.config.maskingEnabled ? new MaskingSession() : undefined;
      const signal = disconnectSignal(req, res);

      if (body?.stream === true) {
        const cid = `chatcmpl-${randomBytes(6).toString("hex")}`;
        let headersSent = false;
        const reply = await this.runCompletion(model, system, messages, rawTools, {
          temperature: typeof body.temperature === "number" ? body.temperature : undefined,
          maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
          params,
          maskSession,
          signal,
          onStreamStart: () => {
            if (!headersSent) {
              headersSent = true;
              res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
            }
          },
          onDelta: (d) => {
            const delta = d.type === "reasoning" ? { reasoning_content: d.text } : { content: d.text };
            res.write(`data: ${JSON.stringify({ id: cid, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          },
        }).catch((error) => streamFailure(res, error, (message) => {
          res.write(`data: ${JSON.stringify({ error: { type: "server_error", message } })}\n\n`);
        }));
        if (!reply) return;
        if (!headersSent) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
        }
        if (reply.toolCalls?.length) {
          res.write(
            `data: ${JSON.stringify({
              id: cid,
              object: "chat.completion.chunk",
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: reply.toolCalls.map((tc, idx) => ({
                      index: idx,
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        const finishReason = reply.stop === "max_tokens" ? "length" : reply.toolCalls?.length ? "tool_calls" : "stop";
        res.write(`data: ${JSON.stringify({ id: cid, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], ...openAIUsage(reply.usage) })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const reply = await this.runCompletion(model, system, messages, rawTools, {
        temperature: typeof body.temperature === "number" ? body.temperature : undefined,
        maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
        params,
        maskSession,
        signal,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `chatcmpl-${randomBytes(6).toString("hex")}`,
        object: "chat.completion",
        model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: reply.text || (reply.toolCalls?.length ? null : ""),
            ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
            ...(reply.toolCalls?.length
              ? {
                  tool_calls: reply.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
                  })),
                }
              : {}),
          },
          finish_reason: reply.stop === "max_tokens" ? "length" : reply.toolCalls?.length ? "tool_calls" : "stop",
        }],
        ...openAIUsage(reply.usage),
      }));
      return;
    }

    if (method === "POST" && url.pathname === "/v1/messages") {
      const body = await this.readJsonBody(req);
      const model = String(body?.model ?? "");
      if (!model) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "model is required" } }));
        return;
      }
      const anthTools: ToolSpec[] = Array.isArray(body?.tools)
        ? body.tools
            .filter((t: any) => t?.name)
            .map((t: any) => ({
              name: String(t.name),
              description: String(t.description ?? ""),
              risk: "read" as const,
              parameters: t.input_schema ?? { type: "object", properties: {} },
              run: async () => "",
            }))
        : [];
      const system = textContent(body?.system, ["text"], "\n");
      if (system === null) return unsupported(res, "Messages currently supports text system content only", true);
      if (body?.thinking?.type === "enabled" || body?.thinking?.type === "adaptive") return unsupported(res, "Messages does not support a thinking configuration", true);
      const messages: Message[] = [];
      for (const m of Array.isArray(body?.messages) ? body.messages : []) {
        if (!m || typeof m !== "object") return unsupported(res, "Invalid Messages input", true);
        if (Array.isArray(m.content)) {
          if (m.content.some((c: any) => !c || !(typeof c.text === "string" && (c.type === "text" || c.type === undefined)) && c.type !== (m.role === "assistant" ? "tool_use" : "tool_result"))) {
            return unsupported(res, "Messages currently supports text, tool_use and text tool_result blocks", true);
          }
          const textParts = m.content.filter((c: any) => c.type === "text" || c.type === undefined).map((c: any) => c.text).join("");
          const toolUses = m.content.filter((c: any) => c?.type === "tool_use").map((c: any) => ({ id: String(c.id), name: String(c.name), args: c.input ?? {} }));
          const toolResults = m.content.filter((c: any) => c?.type === "tool_result");
          if (m.role === "assistant") {
            messages.push({ role: "assistant", content: textParts, ...(toolUses.length ? { toolCalls: toolUses } : {}) });
          } else {
            if (textParts) messages.push({ role: "user", content: textParts });
            for (const tr of toolResults) {
              const trTxt = textContent(tr.content);
              if (trTxt === null) return unsupported(res, "Messages currently supports text tool results only", true);
              messages.push({ role: "tool", toolCallId: String(tr.tool_use_id ?? ""), content: trTxt });
            }
          }
        } else {
          const content = textContent(m.content);
          if (content === null) return unsupported(res, "Messages currently supports text content only", true);
          messages.push({
            role: m.role === "assistant" ? "assistant" : "user",
            content,
          });
        }
      }
      const parsedParams = anthropicRequestParams(body);
      if ("unsupported" in parsedParams) return unsupported(res, parsedParams.unsupported, true);
      const params = parsedParams.params;
      const maskSession = this.config.maskingEnabled ? new MaskingSession() : undefined;
      const signal = disconnectSignal(req, res);

      if (body?.stream === true) {
        const msgId = `msg_${randomBytes(6).toString("hex")}`;
        let headersSent = false;
        const startStream = () => {
          if (headersSent) return;
          headersSent = true;
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          // RB2 BL-05: the Anthropic shape — usage is present from the start (input is only known at the end).
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: msgId, type: "message", role: "assistant", model, content: [],
            stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        };
        const reply = await this.runCompletion(model, system, messages, anthTools, {
          temperature: typeof body.temperature === "number" ? body.temperature : undefined,
          maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
          params,
          maskSession,
          signal,
          onStreamStart: startStream,
          onDelta: (d) => {
            if (d.type === "text") {
              res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: d.text } })}\n\n`);
            }
          },
        }).catch((error) => streamFailure(res, error, (message) => {
          res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message } })}\n\n`);
        }));
        if (!reply) return;
        startStream();
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        if (reply.toolCalls?.length) {
          reply.toolCalls.forEach((tc, idx) => {
            const bi = idx + 1;
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: bi, content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: bi, delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.args ?? {}) } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: bi })}\n\n`);
          });
        }
        // RB2 review N-2: a stop on a stop sequence is reported with the sequence (when the upstream named it).
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: anthropicStop(reply), usage: anthropicUsage(reply.usage) })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }

      const reply = await this.runCompletion(model, system, messages, anthTools, {
        temperature: typeof body.temperature === "number" ? body.temperature : undefined,
        maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
        params,
        maskSession,
        signal,
      });
      res.writeHead(200, { "content-type": "application/json" });
      const contentBlocks: any[] = [];
      if (reply.text || !reply.toolCalls?.length) contentBlocks.push({ type: "text", text: reply.text });
      for (const tc of reply.toolCalls ?? []) {
        contentBlocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args ?? {} });
      }
      res.end(JSON.stringify({
        id: `msg_${randomBytes(6).toString("hex")}`,
        type: "message",
        role: "assistant",
        model,
        content: contentBlocks,
        ...anthropicStop(reply),
        usage: anthropicUsage(reply.usage),
      }));
      return;
    }

    if (method === "POST" && url.pathname === "/v1/responses") {
      const body = await this.readJsonBody(req);
      const model = String(body?.model ?? "");
      if (!model) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model is required" } }));
        return;
      }
      if ((Array.isArray(body?.tools) && body.tools.length > 0) || body?.previous_response_id || body?.conversation) {
        return unsupported(res, "Responses currently supports independent text-only requests without tools");
      }
      const instructions = [typeof body?.instructions === "string" ? body.instructions : ""];
      const rawInput = body?.input;
      const messages: Message[] = [];
      if (typeof rawInput === "string") messages.push({ role: "user", content: rawInput });
      else if (Array.isArray(rawInput)) {
        for (const item of rawInput) {
          if (!item || !["user", "assistant", "developer", "system"].includes(item.role) || (item.type !== undefined && item.type !== "message")) {
            return unsupported(res, "Responses currently supports text message items only");
          }
          const content = textContent(item.content, ["input_text", "output_text", "text"]);
          if (content === null) return unsupported(res, "Responses currently supports text message content only");
          if (item.role === "system" || item.role === "developer") instructions.push(content);
          else messages.push({ role: item.role, content });
        }
      } else if (rawInput != null) return unsupported(res, "Responses input must be a string or a list of text messages");
      const system = instructions.filter(Boolean).join("\n\n");
      const maskSession = this.config.maskingEnabled ? new MaskingSession() : undefined;
      const signal = disconnectSignal(req, res);

      if (body?.stream === true) {
        const rid = `resp_${randomBytes(6).toString("hex")}`;
        let headersSent = false;
        const startStream = () => {
          if (headersSent) return;
          headersSent = true;
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: rid, model } })}\n\n`);
        };
        const reply = await this.runCompletion(model, system, messages, [], {
          temperature: typeof body.temperature === "number" ? body.temperature : undefined,
          maxTokens: typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined,
          maskSession,
          signal,
          onStreamStart: startStream,
          onDelta: (d) => {
            if (d.type === "text") {
              res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: d.text })}\n\n`);
            }
          },
        }).catch((error) => streamFailure(res, error, (message) => {
          res.write(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: rid, model, status: "failed", error: { code: "server_error", message } } })}\n\n`);
        }));
        if (!reply) return;
        startStream();
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: rid, model, output_text: reply.text, usage: responsesUsage(reply.usage) } })}\n\n`);
        res.end();
        return;
      }

      const reply = await this.runCompletion(model, system, messages, [], {
        temperature: typeof body.temperature === "number" ? body.temperature : undefined,
        maxTokens: typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined,
        maskSession,
        signal,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `resp_${randomBytes(6).toString("hex")}`,
        object: "response",
        model,
        output_text: reply.text,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply.text }] }],
        usage: responsesUsage(reply.usage),
      }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  }

  start(): Promise<GatewayStatus> {
    if (this.server) return Promise.resolve(this.status());
    try { this.ensureToken(); } catch (e: any) { if (e?.code !== "credentials_locked") throw e; } // requests answer 401 until re-keyed
    const srv = createServer((req, res) => {
      // Status narrowed to 400–599 and a write failure destroys the socket: no hung request, no unhandled rejection (BC-01).
      void this.handleHttpRequest(req, res).catch((e: unknown) => writeGatewayError(res, e, req.url ?? ""));
    });
    return new Promise((resolve, reject) => {
      srv.once("error", (err) => reject(err));
      srv.listen(this.config.port, "127.0.0.1", () => {
        this.server = srv;
        const addr = srv.address();
        this.actualPort = typeof addr === "object" && addr ? addr.port : this.config.port;
        resolve(this.status());
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.actualPort = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
    });
  }
}

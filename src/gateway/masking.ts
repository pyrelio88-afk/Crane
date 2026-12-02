import { createHmac, randomBytes } from "node:crypto";
import { homedir } from "node:os";

/**
 * Deterministic session PII / secret masking + zero-latency TransformStream SSE chunk unmasking.
 * - Normal text without `{{` streams through with zero buffering (0ms TTFT overhead).
 * - When `{{` appears across arbitrary SSE chunk boundaries (e.g. `{{KEY_` + `12345678}}`),
 *   a tiny sliding buffer holds only the candidate token until `}}` closes or non-token text proves it literal.
 */

export type MaskCategory = "EMAIL" | "KEY" | "PATH";

const MAX_PLACEHOLDER_LEN = 48;
const PLACEHOLDER_RE = /^\{\{(EMAIL|KEY|PATH)_[0-9a-z]{6,12}\}\}$/;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PREFIXED_KEY_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{12,}|xapp-[0-9A-Za-z-]{12,})\b/g;
const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s"'`<>|]+(?:\\[^\s"'`<>|]*)?/g;
const POSIX_USER_PATH_RE = /(?:\/Users\/|\/home\/)[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g;

export class MaskingSession {
  readonly salt: Buffer;
  private forward = new Map<string, string>(); // raw -> placeholder
  private reverse = new Map<string, string>(); // placeholder -> raw

  constructor(salt?: Buffer | string) {
    this.salt = typeof salt === "string" ? Buffer.from(salt, "utf8") : (salt ?? randomBytes(16));
  }

  private placeholderFor(category: MaskCategory, raw: string): string {
    const existing = this.forward.get(raw);
    if (existing) return existing;
    const digest = createHmac("sha256", this.salt).update(`${category}\0${raw}`).digest();
    const num = digest.readUInt32BE(0) * 0x100000000 + digest.readUInt32BE(4);
    let tag = num.toString(36).slice(0, 8).padStart(8, "0");
    let token = `{{${category}_${tag}}}`;
    let n = 1;
    while (this.reverse.has(token) && this.reverse.get(token) !== raw) {
      token = `{{${category}_${tag}${(n++).toString(36)}}}`;
    }
    this.forward.set(raw, token);
    this.reverse.set(token, raw);
    return token;
  }

  /** Deterministically mask sensitive values inside plain text. Same raw value maps to the same token in this session. */
  maskText(input: string): string {
    if (!input) return input;
    let out = input;
    // Mask prefixed API keys / tokens first
    out = out.replace(PREFIXED_KEY_RE, (m) => this.placeholderFor("KEY", m));
    // Mask emails
    out = out.replace(EMAIL_RE, (m) => this.placeholderFor("EMAIL", m));
    // Mask user home directories & paths
    const home = homedir();
    if (home && home.length > 3 && out.includes(home)) {
      out = out.split(home).join(this.placeholderFor("PATH", home));
    }
    out = out.replace(WIN_USER_PATH_RE, (m) => this.placeholderFor("PATH", m));
    out = out.replace(POSIX_USER_PATH_RE, (m) => this.placeholderFor("PATH", m));
    return out;
  }

  /** Recursively mask all string content inside OpenAI/Anthropic/Responses JSON request payloads. */
  maskPayload<T>(payload: T): T {
    if (typeof payload === "string") return this.maskText(payload) as unknown as T;
    if (Array.isArray(payload)) return payload.map((item) => this.maskPayload(item)) as unknown as T;
    if (payload && typeof payload === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) {
        // Never alter model IDs or tool schema property names, only message/prompt content
        if (k === "model" || k === "role" || k === "type" || k === "id") out[k] = v;
        else out[k] = this.maskPayload(v);
      }
      return out as T;
    }
    return payload;
  }

  unmaskToken(token: string): string | undefined {
    return this.reverse.get(token);
  }

  unmaskText(text: string): string {
    if (!text || !text.includes("{{")) return text;
    return text.replace(/\{\{(?:EMAIL|KEY|PATH)_[0-9a-z]+\}\}/g, (m) => this.reverse.get(m) ?? m);
  }

  get mappingCount(): number {
    return this.reverse.size;
  }
}

/**
 * Sliding-window stream unmasker.
 * Flushes non-`{{` prefixes immediately with zero buffering; holds at most one partial `{{...}}` candidate.
 */
export class StreamingUnmasker {
  private session: MaskingSession;
  private pending = "";

  constructor(session: MaskingSession) {
    this.session = session;
  }

  push(chunk: string): string {
    if (!chunk && !this.pending) return "";
    let buf = this.pending + chunk;
    this.pending = "";
    let out = "";

    while (buf.length > 0) {
      const openIdx = buf.indexOf("{{");
      if (openIdx === -1) {
        // Check if buf ends with a single trailing `{` that could start `{{` on the next chunk
        if (buf.endsWith("{")) {
          out += buf.slice(0, -1);
          this.pending = "{";
        } else {
          out += buf;
        }
        break;
      }

      // Emit everything before `{{` immediately with zero delay
      if (openIdx > 0) {
        out += buf.slice(0, openIdx);
        buf = buf.slice(openIdx);
      }

      // Now buf starts with `{{`
      const closeIdx = buf.indexOf("}}", 2);
      if (closeIdx !== -1) {
        const candidate = buf.slice(0, closeIdx + 2);
        const restored = PLACEHOLDER_RE.test(candidate) ? this.session.unmaskToken(candidate) : undefined;
        out += restored ?? candidate;
        buf = buf.slice(closeIdx + 2);
        continue;
      }

      // No closing `}}` yet: bail out early if invalid chars or length proves it cannot be a placeholder.
      // Allow a single trailing `}` because the second `}` may arrive in the very next chunk.
      const partial = buf.slice(2);
      if (buf.length > MAX_PLACEHOLDER_LEN || /[\s\r\n{]|}.+/.test(partial)) {
        out += buf.slice(0, 2);
        buf = buf.slice(2);
        continue;
      }

      // Hold the valid short prefix (`{{...`) for the next chunk
      this.pending = buf;
      break;
    }

    return out;
  }

  flush(): string {
    const rest = this.pending;
    this.pending = "";
    return rest ? this.session.unmaskText(rest) : "";
  }
}

/** Web Standard TransformStream<string, string> wrapping StreamingUnmasker. */
export function createUnmaskTransformStream(session: MaskingSession): TransformStream<string, string> {
  const unmasker = new StreamingUnmasker(session);
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      const out = unmasker.push(chunk);
      if (out) controller.enqueue(out);
    },
    flush(controller) {
      const tail = unmasker.flush();
      if (tail) controller.enqueue(tail);
    },
  });
}

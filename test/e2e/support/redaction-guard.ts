import { readFileSync } from "node:fs";

export interface LeakFinding {
  source: string;
  path: string;
  kind: "forbidden-value" | "heuristic-pattern";
  rule: string;
  snippet: string;
}

export interface ScanOptions {
  source?: string;
  allowRedactedMarkers?: boolean;
  checkEncoded?: boolean;
}

const REDACTED_MARKER_RE = /«secret:[^»\r\n]+»|<CRANE_GATEWAY_TOKEN[^>\r\n]*>/g;

const HEURISTIC_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: "private-key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { rule: "crane-device-token", pattern: /\bcrd_[A-Za-z0-9_-]{16,}\b/g },
  { rule: "crane-gateway-token", pattern: /\bcrg_[A-Za-z0-9_-]{16,}\b/g },
  { rule: "crane-proxy-token", pattern: /\bcrn_[0-9a-fA-F]{12,}\b/g },
  { rule: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { rule: "openai-style-key", pattern: /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}\b/g },
  { rule: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { rule: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { rule: "aws-key-id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { rule: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { rule: "huggingface-token", pattern: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { rule: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { rule: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { rule: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { rule: "authorization-header", pattern: /\bauthorization\s*[:=]\s*["']?(?:Bearer|Basic)\s+[A-Za-z0-9+/=_.-]{12,}/gi },
  { rule: "x-api-key-header", pattern: /\bx-api-key\s*[:=]\s*["']?[A-Za-z0-9_.-]{12,}/gi },
  { rule: "url-embedded-creds", pattern: /https?:\/\/[^/\s:@]+:(?!<REDACTED>@)[^/\s@]{4,}@[^\s/]+/gi },
  {
    rule: "json-secret-field",
    pattern: /"(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)"\s*:\s*"(?!<REDACTED>")([^"\r\n]{8,})"/gi,
  },
];

const STRICT_REDACTION_OVERRIDES: Readonly<Record<string, RegExp>> = {
  "url-embedded-creds": /https?:\/\/[^/\s:@]+:[^/\s@]{4,}@[^\s/]+/gi,
  "json-secret-field": /"(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)"\s*:\s*"([^"\r\n]{8,})"/gi,
};

function maskSnippet(raw: string): string {
  const clean = raw.replace(/[\r\n]+/g, " ").trim();
  if (clean.length <= 8) return "***";
  return `${clean.slice(0, 4)}…${clean.slice(-3)} (len=${clean.length})`;
}

function buildVariants(value: string, checkEncoded: boolean): Array<{ rule: string; needle: string }> {
  const variants: Array<{ rule: string; needle: string }> = [{ rule: "raw", needle: value }];
  if (!checkEncoded) return variants;
  const urlEnc = encodeURIComponent(value);
  if (urlEnc !== value) variants.push({ rule: "url-encoded", needle: urlEnc });
  const b64 = Buffer.from(value, "utf8").toString("base64");
  if (b64.length >= 8) variants.push({ rule: "base64", needle: b64 });
  const b64u = Buffer.from(value, "utf8").toString("base64url");
  if (b64u.length >= 8 && b64u !== b64) variants.push({ rule: "base64url", needle: b64u });
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped !== value) variants.push({ rule: "json-escaped", needle: jsonEscaped });
  return variants;
}

function scanString(
  text: string,
  source: string,
  path: string,
  forbiddenValues: readonly string[],
  allowRedactedMarkers: boolean,
  checkEncoded: boolean,
  findings: LeakFinding[],
): void {
  const normalized = allowRedactedMarkers ? text.replace(REDACTED_MARKER_RE, "<REDACTED>") : text;

  for (const secret of forbiddenValues) {
    if (typeof secret !== "string" || secret.trim().length < 6) continue;
    for (const variant of buildVariants(secret, checkEncoded)) {
      if (normalized.includes(variant.needle)) {
        findings.push({
          source,
          path,
          kind: "forbidden-value",
          rule: variant.rule,
          snippet: maskSnippet(variant.needle),
        });
      }
    }
  }

  for (const { rule, pattern } of HEURISTIC_RULES) {
    const activePattern = !allowRedactedMarkers ? (STRICT_REDACTION_OVERRIDES[rule] ?? pattern) : pattern;
    activePattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = activePattern.exec(normalized)) !== null) {
      findings.push({
        source,
        path,
        kind: "heuristic-pattern",
        rule,
        snippet: maskSnippet(match[0]),
      });
      if (findings.length >= 50) return;
    }
  }
}

function walkTarget(
  value: unknown,
  source: string,
  path: string,
  forbiddenValues: readonly string[],
  allowRedactedMarkers: boolean,
  checkEncoded: boolean,
  seen: WeakSet<object>,
  findings: LeakFinding[],
): void {
  if (findings.length >= 50 || value === null || value === undefined) return;
  if (typeof value === "string") {
    scanString(value, source, path, forbiddenValues, allowRedactedMarkers, checkEncoded, findings);
    return;
  }
  if (Buffer.isBuffer(value)) {
    scanString(value.toString("utf8"), source, path, forbiddenValues, allowRedactedMarkers, checkEncoded, findings);
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      walkTarget(value[i], source, `${path}[${i}]`, forbiddenValues, allowRedactedMarkers, checkEncoded, seen, findings);
      if (findings.length >= 50) return;
    }
    return;
  }

  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    walkTarget(v, source, path ? `${path}.${k}` : k, forbiddenValues, allowRedactedMarkers, checkEncoded, seen, findings);
    if (findings.length >= 50) return;
  }
}

export function scanForCredentialLeaks(
  target: unknown,
  forbiddenValues: readonly string[] = [],
  opts: ScanOptions = {},
): LeakFinding[] {
  const source = opts.source ?? "memory";
  const allowRedactedMarkers = opts.allowRedactedMarkers ?? true;
  const checkEncoded = opts.checkEncoded ?? true;
  const findings: LeakFinding[] = [];
  walkTarget(target, source, "$", forbiddenValues, allowRedactedMarkers, checkEncoded, new WeakSet<object>(), findings);
  return findings;
}

export function assertNoCredentialLeaks(
  target: unknown,
  forbiddenValues: readonly string[] = [],
  opts: ScanOptions = {},
): void {
  const findings = scanForCredentialLeaks(target, forbiddenValues, opts);
  if (findings.length === 0) return;
  const summary = findings
    .slice(0, 5)
    .map((f) => `[${f.source} ${f.path}] ${f.kind}:${f.rule} (${f.snippet})`)
    .join("; ");
  throw new Error(`Credential leak detected (${findings.length} finding(s)): ${summary}`);
}

export function assertFileNoCredentialLeaks(
  filePath: string,
  forbiddenValues: readonly string[] = [],
  opts: Omit<ScanOptions, "source"> = {},
): void {
  const content = readFileSync(filePath, "utf8");
  assertNoCredentialLeaks(content, forbiddenValues, { ...opts, source: filePath });
}

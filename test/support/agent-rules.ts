// Syntax-tree checkers for hard rules moved out of agent prose (agent-text audit step 2).
// Each checker returns "<file>:<line> <what>" strings; an empty list means the rule holds.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export interface Source { rel: string; text: string }

const CODE = /\.(?:ts|mts|cts|mjs|cjs|js)$/;
const SKIP = new Set(["node_modules", "dist", ".generated", "__tests__"]);

/** Non-test source that ships: src/, desktop/, bin/ (declaration files and tests excluded). */
export function shippedSources(root: string): Source[] {
  const out: Source[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (CODE.test(e.name) && !/\.d\.[mc]?ts$/.test(e.name) && !/\.test\./.test(e.name)) out.push({ rel: p, text: readFileSync(join(root, p), "utf8") });
    }
  };
  for (const d of ["src", "desktop", "bin"]) walk(d);
  return out;
}

function parse(rel: string, text: string) {
  const kind = /\.(?:mjs|cjs|js)$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
}
const lineOf = (sf: ts.SourceFile, n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
function visit(n: ts.Node, fn: (n: ts.Node) => void) { fn(n); n.forEachChild((c) => visit(c, fn)); }
const propName = (n: ts.PropertyName | undefined) =>
  n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined;
const callee = (c: ts.CallExpression) =>
  ts.isIdentifier(c.expression) ? c.expression.text : ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : "";

// ---------- User-Agent ----------
const BROWSER_UA = /Mozilla\/\d|AppleWebKit\/|Chrome\/\d|Safari\/\d|Firefox\/\d|Edg\/\d|MSIE \d|Trident\//;
/** True when `v` is CRANE_USER_AGENT itself or a template that starts with it (`${CRANE_USER_AGENT} (research check)`). */
function isCraneUa(v: ts.Expression): boolean {
  if (ts.isIdentifier(v)) return v.text === "CRANE_USER_AGENT";
  if (ts.isTemplateExpression(v)) return v.head.text === "" && ts.isIdentifier(v.templateSpans[0].expression) && v.templateSpans[0].expression.text === "CRANE_USER_AGENT";
  return false;
}
export function checkUserAgent(rel: string, text: string): string[] {
  const sf = parse(rel, text);
  const out: string[] = [];
  visit(sf, (n) => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && BROWSER_UA.test(n.text)) {
      out.push(`${rel}:${lineOf(sf, n)} browser-like User-Agent string`);
    }
    if (ts.isPropertyAssignment(n) && /^user-?agent$/i.test(propName(n.name) ?? "") && !isCraneUa(n.initializer)) {
      out.push(`${rel}:${lineOf(sf, n)} user-agent header is not CRANE_USER_AGENT`);
    }
    if (ts.isCallExpression(n)) {
      const name = callee(n);
      if (/^(setUserAgent|setUserAgentOverride)$/.test(name)) out.push(`${rel}:${lineOf(sf, n)} ${name}() overrides the User-Agent`);
      const [k, v] = n.arguments;
      if (/^(set|append)$/.test(name) && k && ts.isStringLiteralLike(k) && /^user-agent$/i.test(k.text) && v && !isCraneUa(v)) {
        out.push(`${rel}:${lineOf(sf, n)} headers.${name}("user-agent") is not CRANE_USER_AGENT`);
      }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) && n.left.name.text === "userAgent") {
      out.push(`${rel}:${lineOf(sf, n)} assigns .userAgent`);
    }
  });
  return out;
}

// ---------- proxy fail-closed ----------
const DIRECT_FETCH = new Set(["fetch", "safeFetch", "undiciFetch"]);
function callsAny(n: ts.Node, names: Set<string>): boolean {
  let hit = false;
  visit(n, (x) => { if (!hit && ts.isCallExpression(x) && ts.isIdentifier(x.expression) && names.has(x.expression.text)) hit = true; });
  return hit;
}
/**
 * A function that sends through a dedicated proxy (calls proxiedFetch) must not, on failure, send the same
 * request another way: no direct fetch inside a catch clause, a .catch() handler or a .then() rejection handler.
 */
export function checkFailClosed(rel: string, text: string): string[] {
  const sf = parse(rel, text);
  const out: string[] = [];
  const PROXIED = new Set(["proxiedFetch"]);
  visit(sf, (fn) => {
    if (!(ts.isFunctionLike(fn) && "body" in fn && fn.body)) return;
    if (!callsAny(fn.body, PROXIED)) return;
    visit(fn.body, (n) => {
      if (ts.isCatchClause(n) && callsAny(n.block, DIRECT_FETCH)) out.push(`${rel}:${lineOf(sf, n)} catch falls back to a direct fetch after proxiedFetch`);
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const m = n.expression.name.text;
        const handler = m === "catch" ? n.arguments[0] : m === "then" ? n.arguments[1] : undefined;
        if (handler && callsAny(handler, DIRECT_FETCH)) out.push(`${rel}:${lineOf(sf, n)} .${m}() rejection handler falls back to a direct fetch`);
      }
    });
  });
  return [...new Set(out)];
}

// ---------- secrets in logs ----------
const SECRET_NAME = /^(?:api[_-]?keys?|secrets?|password|passwd|access[_-]?token|refresh[_-]?token|id[_-]?token|bearer|authorization|cookies?|proxy[_-]?url|proxy[_-]?password|private[_-]?key|credentials?|raw[_-]?key)$/i;
function isLogCall(c: ts.CallExpression): boolean {
  const e = c.expression;
  if (!ts.isPropertyAccessExpression(e)) return false;
  const obj = e.expression.getText();
  if (obj === "console") return /^(log|error|warn|info|debug|trace)$/.test(e.name.text);
  return /^process\.(stdout|stderr)$/.test(obj) && e.name.text === "write";
}
export function checkSecretLogging(rel: string, text: string): string[] {
  const sf = parse(rel, text);
  const out: string[] = [];
  visit(sf, (n) => {
    if (!ts.isCallExpression(n) || !isLogCall(n)) return;
    for (const a of n.arguments) visit(a, (x) => {
      const name = ts.isIdentifier(x) ? x.text : ts.isPropertyAccessExpression(x) ? x.name.text : undefined;
      // `obj.apiKey` and bare `apiKey` count; the object part of a property access is visited separately.
      const isLabel = ts.isIdentifier(x) && ((ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) || (ts.isPropertyAssignment(x.parent) && x.parent.name === x));
      if (name && SECRET_NAME.test(name) && !isLabel) {
        out.push(`${rel}:${lineOf(sf, x)} logs \`${x.getText(sf)}\``);
      }
    });
  });
  return out;
}

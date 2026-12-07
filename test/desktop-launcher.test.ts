import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// The Windows launcher is compiled on the user's machine by .NET Framework 4's csc.exe (4.0.30319),
// which only accepts C# 5. Linux CI has no C# compiler, so scan the source for C# 6+ syntax.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(ROOT, "desktop", "launcher.cs"), "utf8");

/** Remove comments and the contents of string/char literals (quotes kept), so only code is scanned. */
function codeOnly(cs: string): string {
  let out = "";
  for (let i = 0; i < cs.length;) {
    const c = cs[i], n = cs[i + 1];
    if (c === "/" && n === "/") { while (i < cs.length && cs[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { const end = cs.indexOf("*/", i + 2); i = end < 0 ? cs.length : end + 2; out += " "; continue; }
    const interp = c === "$" && (n === '"' || (n === "@" && cs[i + 2] === '"'));
    if (interp) { out += "$"; i++; continue; } // keep the marker visible to the checks
    if (c === "@" && n === '"') {
      out += '@"'; i += 2;
      while (i < cs.length) { if (cs[i] === '"' && cs[i + 1] === '"') { i += 2; continue; } if (cs[i] === '"') break; i++; }
      out += '"'; i++; continue;
    }
    if (c === '"' || c === "'") {
      out += c; i++;
      while (i < cs.length && cs[i] !== c) { if (cs[i] === "\\") i++; i++; }
      out += c; i++; continue;
    }
    out += c; i++;
  }
  return out;
}

const FORBIDDEN: [string, RegExp][] = [
  ["string interpolation $\"\"", /\$@?"/],
  ["null-conditional ?. / ?[", /\?\.[A-Za-z_]|\?\[/],
  ["nameof", /\bnameof\s*\(/],
  ["expression-bodied member", /^\s*(?:(?:public|private|protected|internal|static|override|virtual|sealed|abstract|readonly|extern|new)\s+)+[\w<>,.\[\]\s]+?\s+\w+\s*(?:\([^)]*\))?\s*=>/m],
  ["auto-property initializer", /\{\s*get;\s*(?:(?:private\s+)?set;\s*)?\}\s*=/],
  ["getter-only auto-property", /\{\s*get;\s*\}/],
  ["exception filter (when)", /\bcatch\s*\([^)]*\)\s*when\b/],
  ["out variable declaration", /\bout\s+var\b|\bout\s+(?:int|string|bool|long|uint|double)\s+\w+\s*\)\s*[;)&|]/],
  ["pattern matching (is T x)", /\bis\s+[A-Z]\w*\s+[a-z_]\w*\b/],
  ["switch expression", /\bswitch\s*\{/],
  ["default literal", /\bdefault\s*[;,)]/],
  ["??=", /\?\?=/],
  ["throw expression", /\?\?\s*throw\b|\?[^:;]*:\s*throw\b/],
  ["digit separator", /\b\d+_\d/],
  ["binary literal", /\b0[bB][01]/],
  ["using static", /^\s*using\s+static\b/m],
  ["using declaration", /^\s*using\s+(?:var|[A-Z]\w*)\s+\w+\s*=[^;]*;\s*$/m],
  ["tuple syntax", /\(\s*(?:int|string|bool|var)\s+\w+\s*,\s*(?:int|string|bool|var)\s+\w+\s*\)\s*=/],
  ["record / init", /\brecord\s+(?:class\s+)?[A-Z]|\binit;/],
  ["nullable reference annotation", /\bstring\?\s/],
  ["async/await (avoided on purpose)", /\bawait\s|\basync\s+\w/],
];

test("launcher.cs uses only C# 5 syntax (csc 4.0.30319)", () => {
  // P/Invoke declarations (`static extern ... out uint pid);`) are signatures, not out-variable declarations.
  const code = codeOnly(source).split("\n").filter((l) => !/\bextern\b/.test(l)).join("\n");
  for (const [name, re] of FORBIDDEN) {
    const m = code.match(re);
    assert.equal(m, null, `${name}: ${m ? JSON.stringify(code.slice(Math.max(0, m.index! - 40), m.index! + 60)) : ""}`);
  }
});

test("the scanner itself catches C# 6+ syntax", () => {
  const bad = [
    'var s = $"port {p}";', "var n = x?.Length;", "var k = nameof(x);", "        public int Port => port;",
    "public string Name { get; set; } = \"x\";", "public int Id { get; }", "catch (Exception e) when (e != null) { }",
    "int.TryParse(s, out var v);", "if (int.TryParse(s, out int v)) { }", "if (o is Process p) { }", "var r = x switch { _ => 1 };", "int z = default;",
    "a ??= b;", "var q = a ?? throw new Exception();", "int big = 1_000;", "int b = 0b101;", "using static System.Math;",
    "    using var f = File.Open(p);",
  ];
  for (const line of bad) assert.ok(FORBIDDEN.some(([, re]) => re.test(codeOnly(line))), line);
  const ok = ['var s = "a $\\"b\\" ?. nameof(x)";', "// x?.y $\"\"", "list.ForEach(delegate(int i) { });", "Func<int> f = () => 1;",
    "tray.MouseClick += delegate(object s, MouseEventArgs e) { };", "switch (x) { default: break; }", "public static int Pick(string a) { return 1; }",
    "static int Send(string m, out string text)\n{"];
  for (const line of ok) assert.ok(!FORBIDDEN.some(([, re]) => re.test(codeOnly(line))), line);
});

test("launcher talks to endpoints and files the server actually provides", () => {
  const server = readFileSync(join(ROOT, "src", "server.ts"), "utf8");
  const cli = readFileSync(join(ROOT, "src", "cli.ts"), "utf8");
  for (const s of ['"/api/ping"', '"/api/desktop/bootstrap"', '"/api/health"', '"/api/status"', '"/api/shutdown"', '"/api/devices/pair"', '"/api/settings"'])
    assert.ok(source.includes(`Url(${s})`), s);
  assert.match(server, /parts\[0\] === "desktop" && parts\[1\] === "bootstrap"/);
  assert.match(server, /parts\[0\] === "shutdown"/);
  assert.match(server, /parts\[0\] === "status"/);
  assert.match(server, /"state", "desktop\.json"/);
  assert.ok(source.includes('"desktop.json"') && source.includes('"desktop.lock"'));
  assert.ok(source.includes("serve --desktop") && /flag\("desktop"\)/.test(cli));
  assert.ok(source.includes('"CRANE_DESKTOP_SECRET"') && cli.includes("delete process.env.CRANE_DESKTOP_SECRET"));
  // The long-lived token stays off command lines: the window gets a one-time pairing code.
  assert.ok(!/#token=/.test(source));
  assert.ok(source.includes('"#pair="'));
  // Start at sign-in exists and is off unless toggled; quitting asks the server first.
  assert.ok(source.includes("CurrentVersion\\Run"));
  assert.ok(source.indexOf('Url("/api/shutdown")') < source.indexOf("p.Kill()"));
  assert.ok(source.includes("req.Proxy = null"));
});

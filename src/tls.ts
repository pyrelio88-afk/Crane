/**
 * 局域网自签 TLS（`crane serve --lan --tls`，默认关）。
 * 证书用系统里的 openssl 现生成，放在 ~/.crane/tls/：key.pem（0600）、cert.pem、meta.json（覆盖的主机）。
 * 找不到 openssl 就直接报错，绝不悄悄退回明文。手机首次需要手动信任这张证书。
 */
import { execFileSync } from "node:child_process";
import { X509Certificate, createPrivateKey, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TlsMaterial { key: string; cert: string; fingerprint256: string; hosts: string[]; created: boolean; dir: string }

const VALID_DAYS = 397; // stay under the 398-day limit browsers and iOS apply to server certificates

/** Locate an openssl binary: CRANE_OPENSSL, then PATH, then the copy Git for Windows ships. */
export function findOpenssl(env = process.env): string | null {
  const candidates = env.CRANE_OPENSSL ? [env.CRANE_OPENSSL] : ["openssl",
    ...(process.platform === "win32" ? [
      join(env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe"),
      join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "usr", "bin", "openssl.exe"),
    ] : [])];
  for (const bin of candidates) {
    try { execFileSync(bin, ["version"], { stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }); return bin; } catch {}
  }
  return null;
}

const sanFor = (hosts: string[]) => hosts.map((h) => (/^[\d.]+$/.test(h) || h.includes(":") ? `IP:${h}` : `DNS:${h}`)).join(",");

/**
 * A self-signed certificate valid for `hosts` (always plus localhost / 127.0.0.1). Reused while it
 * covers every requested host and has more than 30 days left; otherwise regenerated atomically.
 */
export function ensureCert(home: string, extraHosts: string[], opts: { openssl?: string | null } = {}): TlsMaterial {
  const dir = join(home, "tls");
  const hosts = [...new Set(["localhost", "127.0.0.1", ...extraHosts.filter((h) => /^[\w.:-]+$/.test(h))])];
  const keyPath = join(dir, "key.pem"), certPath = join(dir, "cert.pem"), metaPath = join(dir, "meta.json");
  if (existsSync(keyPath) && existsSync(certPath) && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      const cert = readFileSync(certPath, "utf8");
      const x = new X509Certificate(cert);
      const left = new Date(x.validTo).getTime() - Date.now();
      if (Array.isArray(meta.hosts) && hosts.every((h) => meta.hosts.includes(h)) && left > 30 * 86400_000)
        return { key: readFileSync(keyPath, "utf8"), cert, fingerprint256: x.fingerprint256, hosts: meta.hosts, created: false, dir };
    } catch {} // unreadable: regenerate
  }
  const openssl = opts.openssl === undefined ? findOpenssl() : opts.openssl;
  if (!openssl) throw new Error("--tls needs openssl to create a certificate, and none was found (set CRANE_OPENSSL to its path; Git for Windows includes one). Not starting without TLS.");
  const tmp = join(home, `.tls-${process.pid}-${randomBytes(4).toString("hex")}.tmp`); // same filesystem: renames stay atomic
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  try {
    execFileSync(openssl, [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-sha256",
      "-days", String(VALID_DAYS), "-subj", "/CN=Crane (this computer)/O=Crane local",
      "-keyout", join(tmp, "key.pem"), "-out", join(tmp, "cert.pem"),
      // CA:TRUE so a phone can install it as a trusted profile/root for this one server.
      "-addext", `subjectAltName=${sanFor(hosts)}`,
      "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext", "keyUsage=critical,digitalSignature,keyCertSign",
      "-addext", "extendedKeyUsage=serverAuth",
    ], { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    chmodSync(join(tmp, "key.pem"), 0o600);
    writeFileSync(join(tmp, "meta.json"), JSON.stringify({ hosts, created: Date.now() }, null, 2) + "\n", { mode: 0o600 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Key first: a crash between renames leaves an unmatched pair, which the X509 check above rejects.
    for (const f of ["key.pem", "cert.pem", "meta.json"]) renameSync(join(tmp, f), join(dir, f));
  } catch (e: any) {
    throw new Error(`could not create a TLS certificate with ${openssl}: ${String(e.stderr ?? e.message).trim().split("\n").pop()}`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  const key = readFileSync(keyPath, "utf8"), cert = readFileSync(certPath, "utf8");
  const x = new X509Certificate(cert);
  if (!x.checkPrivateKey(createPrivateKey(key))) throw new Error("generated TLS key does not match its certificate");
  return { key, cert, fingerprint256: x.fingerprint256, hosts, created: true, dir };
}

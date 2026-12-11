// Desktop mode plumbing for startServer: the state/desktop.json record the desktop launcher reads, and, with
// phone access over TLS, the desktop window's own plain listener.
//
// Desktop + TLS (phone over HTTPS): the TLS port is for phones, and a second, plain listener on 127.0.0.1 (any free
// port) serves the desktop window, whose system WebView cannot be told to trust only Crane's self-signed certificate
// (and must not be told to skip certificate checks). The record then reads
// {pid, port: <loopback port>, phonePort: <TLS port>, phoneTls: true, startedAt}; without TLS it is {pid, port, startedAt}.
import { createServer, type RequestListener } from "node:http";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";

/** The desktop window's plain listener, loopback only. Same request handler as the main server. */
export function desktopLoopback(handler: RequestListener) {
  const server = createServer(handler);
  return {
    /** Listen on 127.0.0.1, any free port; resolves with the port. */
    listen: () => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const a = server.address();
        resolve(typeof a === "object" && a ? a.port : 0);
      });
    }),
    /** Stop accepting and drop idle connections; resolves once every connection is gone. */
    close: () => new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeIdleConnections();
    }),
    /** Cut whatever is still open (a stuck client). */
    closeAllConnections: () => server.closeAllConnections(),
  };
}

/** Record which process serves which port (written atomically). `loopbackPort`: desktop + TLS, see above. */
export function writeDesktopRecord(path: string, port: number, loopbackPort?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, loopbackPort === undefined
    ? { pid: process.pid, port, startedAt: Date.now() }
    : { pid: process.pid, port: loopbackPort, phonePort: port, phoneTls: true, startedAt: Date.now() });
}

/** Remove the desktop record only if it is ours (a newer instance may have replaced it). */
export function removeDesktopRecord(path: string) {
  try { if (JSON.parse(readFileSync(path, "utf8")).pid === process.pid) unlinkSync(path); } catch {}
}

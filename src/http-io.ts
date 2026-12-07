/**
 * BX-S03 / BX-S14 (iter-1203 server fixes): request-body reading and the SSE response guard, moved out of server.ts.
 * Zero dependencies beyond node:http types.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** A slow reader must not retain an unbounded response buffer (including replay and heartbeats). */
const SSE_MAX_BACKLOG = 1024 * 1024;
/** An oversized frame may start only while at most this much is queued (headers, the greeting, a few small frames). */
const OVERSIZE_START = 64 * 1024;
/** Default request-body cap for JSON bodies. */
const BODY_LIMIT = 5_000_000;

const tooLarge = () => Object.assign(new Error("body too large"), { status: 413 });

/**
 * Any JSON body (`{}` when empty), at most `limit` bytes. Over the limit it rejects with 413 WITHOUT destroying the request:
 * a declared Content-Length over the limit is refused before reading, and a streamed overflow stops buffering and lets the
 * rest drain, so the client receives the 413 instead of a connection reset (BX-S14).
 */
export function readJsonBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<any> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) { req.resume(); return Promise.reject(tooLarge()); }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    const onData = (c: Buffer) => {
      size += c.length;
      if (over) return;
      if (size > limit) { over = true; chunks.length = 0; reject(tooLarge()); return; } // keep draining, buffer nothing more
      chunks.push(c);
    };
    req.on("data", onData);
    req.once("error", reject);
    req.once("end", () => {
      if (over) return;
      try { resolve(size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch { reject(Object.assign(new Error("invalid JSON body"), { status: 400 })); }
    });
  });
}

/**
 * Start an SSE response and guard its write(): all SSE producers, including room streams, share the backlog bound. No extra
 * queue on backpressure: a reader that falls behind is disconnected and resumes by event id.
 *
 * BX-S03: a single frame larger than the bound (a 3 MB user message — the body cap is 5 MB) is written when the buffer is
 * (almost) empty, and the bound then applies to everything queued on top of it until it drains; ordinary frames keep the
 * strict accumulated bound. Before, such a frame always destroyed the response — before the headers were even flushed —
 * and every replay through it was cut again.
 */
export function sseHead(res: ServerResponse) {
  const write = res.write.bind(res);
  let allowance = 0; // bytes of one oversized frame still in the buffer
  res.on("drain", () => { allowance = 0; });
  res.write = (chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
    if (res.destroyed || res.writableEnded) return false;
    const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : undefined) : chunk.byteLength;
    if (res.writableLength + bytes > SSE_MAX_BACKLOG + allowance) {
      // only a frame that is by itself over the bound, written onto an (almost) empty buffer, gets an allowance — one at a time
      if (allowance || bytes <= SSE_MAX_BACKLOG || res.writableLength > OVERSIZE_START) { res.destroy(); return false; }
      allowance = bytes + 1024; // + HTTP chunk framing
    }
    try {
      const ready = typeof encoding === "string" ? write(chunk, encoding, callback) : write(chunk, encoding ?? callback);
      // writableLength also includes HTTP framing; check it again after the actual write.
      if (res.writableLength > SSE_MAX_BACKLOG + allowance) { res.destroy(); return false; }
      return ready;
    } catch { res.destroy(); return false; }
  };
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": crane\n\n");
}

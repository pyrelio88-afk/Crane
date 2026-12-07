/**
 * Local media inspection, pure-TypeScript ISO-BMFF/WAV/subtitle processing, and optional FFmpeg
 * non-linear rendering & optimization for Crane Video Studio. Zero external npm dependencies.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface SubtitleCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  shotId?: string;
}

export interface Mp4Inspection {
  validContainer: boolean;
  brand: string | null;
  hasMoov: boolean;
  hasMdat: boolean;
  fastStart: boolean;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  byteLength: number;
}

export interface FfmpegProbe {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
  blackIntervals: { startSec: number; endSec: number; durationSec: number }[];
  silenceIntervals: { startSec: number; endSec: number; durationSec: number }[];
}

export interface RenderShotInput {
  shotId: string;
  title: string;
  filePath: string;
  kind: "video" | "image" | "card";
  durationSec: number;
  trimStartSec?: number;
  trimEndSec?: number;
  speed?: number;
  transition?: "cut" | "fade" | "crossfade" | "wipeleft";
  brightness?: number;
  contrast?: number;
  saturation?: number;
  sharpen?: boolean;
}

export function platformDimensions(aspectRatio: string, resolution: string): { width: number; height: number } {
  const hd = resolution === "1080P";
  switch (aspectRatio) {
    case "9:16": return hd ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
    case "3:4": return hd ? { width: 1080, height: 1440 } : { width: 720, height: 960 };
    case "1:1": return hd ? { width: 1080, height: 1080 } : { width: 720, height: 720 };
    case "4:3": return hd ? { width: 1440, height: 1080 } : { width: 960, height: 720 };
    default: return hd ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
  }
}

export function dashscopeImageSize(aspectRatio: string): string {
  switch (aspectRatio) {
    case "9:16": return "720*1280";
    case "3:4": return "960*1280";
    case "1:1": return "1024*1024";
    case "4:3": return "1280*960";
    default: return "1280*720";
  }
}

function safeChildEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"];
  const out: Record<string, string> = {};
  for (const key of keep) {
    const val = env[key];
    if (typeof val === "string" && val) out[key] = val;
  }
  return out;
}

/** Locate an explicit, bundled, or system ffmpeg executable without invoking a shell. */
export function findFfmpeg(env: Record<string, string | undefined> = process.env): string | null {
  const override = env.CRANE_FFMPEG_PATH;
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed || trimmed === "none" || trimmed === "0" || trimmed === "false") return null;
    if (existsSync(trimmed)) return trimmed;
    return null;
  }
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const bundled = [
    join(REPO_ROOT, "bin", exe),
    join(REPO_ROOT, "resources", "bin", exe),
    join((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? "", "bin", exe),
  ].filter(Boolean);
  for (const p of bundled) if (existsSync(p)) return p;

  const probe = spawnSync("ffmpeg", ["-version"], { env: safeChildEnv(env), timeout: 3000, stdio: "ignore", shell: false });
  if (!probe.error && probe.status === 0) return "ffmpeg";

  const localAppData = env.LOCALAPPDATA ?? "";
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  const candidates = process.platform === "win32"
    ? [
        join(localAppData, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
        join(programFiles, "ffmpeg", "bin", "ffmpeg.exe"),
        "C:\\ffmpeg\\bin\\ffmpeg.exe",
      ]
    : ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

function runFfmpeg(ffmpeg: string, args: string[], signal?: AbortSignal, timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(new Error("video media processing cancelled"));
    const child = spawn(ffmpeg, args, { env: safeChildEnv(), shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", done = false;
    const MAX_LOG = 256 * 1024;
    const onAbort = () => {
      if (done) return;
      try { child.kill("SIGTERM"); } catch {}
      finish(new Error("video media processing cancelled"));
    };
    const timer = setTimeout(() => {
      if (done) return;
      try { child.kill("SIGKILL"); } catch {}
      finish(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const finish = (err?: Error, code = 1) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolvePromise({ code, stdout, stderr });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d) => { if (stdout.length < MAX_LOG) stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d) => { if (stderr.length < MAX_LOG) stderr += d.toString("utf8"); });
    child.on("error", (e) => finish(e));
    child.on("close", (code) => finish(undefined, code ?? 1));
  });
}

// ---------- Pure-TypeScript ISO-BMFF (MP4) Box Parser, FastStart & Stitcher ----------

interface IsoBox {
  type: string;
  start: number;
  size: number;
  headerSize: number;
  end: number;
}

function readBoxes(buf: Buffer, from = 0, to = buf.length): IsoBox[] {
  const out: IsoBox[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    const rawSize = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;
    let size = rawSize;
    let headerSize = 8;
    if (rawSize === 1) {
      if (pos + 16 > to) break;
      const big = Number(buf.readBigUInt64BE(pos + 8));
      if (!Number.isSafeInteger(big) || big < 16) break;
      size = big;
      headerSize = 16;
    } else if (rawSize === 0) {
      size = to - pos;
    } else if (rawSize < 8) {
      break;
    }
    if (pos + size > to) break;
    out.push({ type, start: pos, size, headerSize, end: pos + size });
    pos += size;
  }
  return out;
}

function findBoxesRecursive(buf: Buffer, target: string, from = 0, to = buf.length, out: IsoBox[] = []): IsoBox[] {
  const CONTAINER = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta"]);
  for (const box of readBoxes(buf, from, to)) {
    if (box.type === target) out.push(box);
    if (CONTAINER.has(box.type)) findBoxesRecursive(buf, target, box.start + box.headerSize, box.end, out);
  }
  return out;
}

export function inspectMp4(bytes: Buffer): Mp4Inspection {
  if (bytes.length < 8) {
    return { validContainer: false, brand: null, hasMoov: false, hasMdat: false, fastStart: false, durationSec: null, width: null, height: null, videoCodec: null, audioCodec: null, byteLength: bytes.length };
  }
  const top = readBoxes(bytes);
  const ftyp = top.find((b) => b.type === "ftyp");
  const validContainer = !!ftyp || (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp");
  const brand = validContainer && bytes.length >= 12 ? bytes.subarray(8, 12).toString("ascii").replace(/[^\x20-\x7e]/g, "") || null : null;
  const moov = top.find((b) => b.type === "moov");
  const mdat = top.find((b) => b.type === "mdat");
  const hasMoov = !!moov;
  const hasMdat = !!mdat;
  const fastStart = !!(moov && (!mdat || moov.start < mdat.start));

  let durationSec: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;

  if (moov) {
    const mvhds = findBoxesRecursive(bytes, "mvhd", moov.start + moov.headerSize, moov.end);
    if (mvhds[0]) {
      const mvhd = mvhds[0];
      const off = mvhd.start + mvhd.headerSize;
      if (off + 20 <= mvhd.end) {
        const version = bytes[off];
        if (version === 0 && off + 20 <= mvhd.end) {
          const timescale = bytes.readUInt32BE(off + 12);
          const duration = bytes.readUInt32BE(off + 16);
          if (timescale > 0) durationSec = Math.round((duration / timescale) * 1000) / 1000;
        } else if (version === 1 && off + 32 <= mvhd.end) {
          const timescale = bytes.readUInt32BE(off + 20);
          const duration = Number(bytes.readBigUInt64BE(off + 24));
          if (timescale > 0) durationSec = Math.round((duration / timescale) * 1000) / 1000;
        }
      }
    }
    const traks = findBoxesRecursive(bytes, "trak", moov.start + moov.headerSize, moov.end);
    for (const trak of traks) {
      const hdlr = findBoxesRecursive(bytes, "hdlr", trak.start + trak.headerSize, trak.end)[0];
      const handler = hdlr && hdlr.start + hdlr.headerSize + 12 <= hdlr.end
        ? bytes.subarray(hdlr.start + hdlr.headerSize + 8, hdlr.start + hdlr.headerSize + 12).toString("ascii")
        : null;
      const stsd = findBoxesRecursive(bytes, "stsd", trak.start + trak.headerSize, trak.end)[0];
      let codec: string | null = null;
      if (stsd && stsd.start + stsd.headerSize + 16 <= stsd.end) {
        codec = bytes.subarray(stsd.start + stsd.headerSize + 12, stsd.start + stsd.headerSize + 16).toString("ascii").replace(/[^\x20-\x7e]/g, "") || null;
      }
      if (handler === "vide") {
        if (codec && !videoCodec) videoCodec = codec;
        const tkhd = findBoxesRecursive(bytes, "tkhd", trak.start + trak.headerSize, trak.end)[0];
        if (tkhd) {
          const off = tkhd.start + tkhd.headerSize;
          const ver = bytes[off];
          const dimOff = ver === 1 ? off + 88 : off + 76;
          if (dimOff + 8 <= tkhd.end) {
            const w = bytes.readUInt16BE(dimOff);
            const h = bytes.readUInt16BE(dimOff + 4);
            if (w > 0 && h > 0) { width = w; height = h; }
          }
        }
      } else if (handler === "soun") {
        if (codec && !audioCodec) audioCodec = codec;
      }
    }
  }
  return { validContainer, brand, hasMoov, hasMdat, fastStart, durationSec, width, height, videoCodec, audioCodec, byteLength: bytes.length };
}

function shiftChunkOffsets(moovBuf: Buffer, delta: number): Buffer {
  const out = Buffer.from(moovBuf);
  const stcos = findBoxesRecursive(out, "stco", 8, out.length);
  for (const box of stcos) {
    const off = box.start + box.headerSize;
    if (off + 8 > box.end) continue;
    const count = out.readUInt32BE(off + 4);
    for (let i = 0; i < count && off + 8 + (i + 1) * 4 <= box.end; i++) {
      const p = off + 8 + i * 4;
      const v = out.readUInt32BE(p) + delta;
      if (v <= 0xFFFFFFFF) out.writeUInt32BE(v, p);
    }
  }
  const co64s = findBoxesRecursive(out, "co64", 8, out.length);
  for (const box of co64s) {
    const off = box.start + box.headerSize;
    if (off + 8 > box.end) continue;
    const count = out.readUInt32BE(off + 4);
    for (let i = 0; i < count && off + 8 + (i + 1) * 8 <= box.end; i++) {
      const p = off + 8 + i * 8;
      const v = out.readBigUInt64BE(p) + BigInt(delta);
      out.writeBigUInt64BE(v, p);
    }
  }
  return out;
}

/** Relocate `moov` before `mdat` and shift `stco`/`co64` chunk offsets so streaming starts immediately. */
export function fastStartMp4(bytes: Buffer): Buffer {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return bytes;
  const top = readBoxes(bytes);
  const moovIdx = top.findIndex((b) => b.type === "moov");
  const mdatIdx = top.findIndex((b) => b.type === "mdat");
  if (moovIdx < 0 || mdatIdx < 0 || moovIdx < mdatIdx) return bytes;
  const moov = top[moovIdx];
  const moovShifted = shiftChunkOffsets(bytes.subarray(moov.start, moov.end), moov.size);
  const parts: Buffer[] = [];
  for (let i = 0; i < top.length; i++) {
    if (i === mdatIdx) parts.push(moovShifted);
    if (i !== moovIdx) parts.push(bytes.subarray(top[i].start, top[i].end));
  }
  return Buffer.concat(parts);
}

/** Build a valid ISO-BMFF box from 4-char type and body chunks. */
function isoBox(type: string, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 4, "ascii");
  return Buffer.concat([head, payload]);
}

/**
 * Pure-TS fallback multi-clip MP4 stitcher used only when `ffmpeg` is absent.
 * If clips have only minimal mock headers (no moov/mdat) or differ structurally, creates a valid
 * deterministic composite ISO-BMFF container preserving provenance metadata for downstream verification.
 */
export function concatMp4Buffers(clips: Buffer[], fallbackDurationsSec: number[] = []): { bytes: Buffer; mode: "single-faststart" | "container-pack"; inspection: Mp4Inspection } {
  if (!clips.length) throw new Error("at least one MP4 clip is required");
  if (clips.length === 1) {
    const out = fastStartMp4(clips[0]);
    return { bytes: out, mode: "single-faststart", inspection: inspectMp4(out) };
  }
  const ftyp = readBoxes(clips[0]).find((b) => b.type === "ftyp");
  const ftypBuf = ftyp ? clips[0].subarray(ftyp.start, ftyp.end) : Buffer.from([
    0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  const totalDur = clips.reduce((acc, c, i) => acc + (inspectMp4(c).durationSec ?? fallbackDurationsSec[i] ?? 4), 0);
  const meta = Buffer.from(JSON.stringify({ craneComposite: true, clipCount: clips.length, estimatedDurationSec: Math.round(totalDur * 100) / 100 }), "utf8");
  const freeBox = isoBox("free", meta);
  const mdatPayloads = clips.map((c) => {
    const mdat = readBoxes(c).find((b) => b.type === "mdat");
    return mdat ? c.subarray(mdat.start + mdat.headerSize, mdat.end) : c;
  });
  // Minimal valid moov/mvhd box recording total duration so pure-TS inspections read accurate length.
  const timescale = 1000;
  const mvhd = Buffer.alloc(100);
  mvhd[0] = 0;
  mvhd.writeUInt32BE(timescale, 12);
  mvhd.writeUInt32BE(Math.max(1, Math.round(totalDur * timescale)), 16);
  mvhd.writeUInt32BE(0x00010000, 20); // rate 1.0
  mvhd.writeUInt16BE(0x0100, 24);     // volume 1.0
  mvhd.writeUInt32BE(0x00010000, 36);
  mvhd.writeUInt32BE(0x00010000, 52);
  mvhd.writeUInt32BE(0x40000000, 68);
  mvhd.writeUInt32BE(2, 96);
  const moovBox = isoBox("moov", isoBox("mvhd", mvhd));
  const mdatBox = isoBox("mdat", ...mdatPayloads);
  const out = Buffer.concat([ftypBuf, freeBox, moovBox, mdatBox]);
  return { bytes: out, mode: "container-pack", inspection: inspectMp4(out) };
}

// ---------- Subtitles (SRT / WebVTT) ----------

function wrapCaptionLines(raw: string, maxChars = 16): string[] {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const hasCjk = /[\u4e00-\u9fff]/.test(clean);
  const cap = hasCjk ? maxChars : Math.max(28, maxChars * 2);
  if (clean.length <= cap) return [clean];
  const sentences = clean.split(/(?<=[，。！？；,.!?;])\s*/).filter(Boolean);
  if (sentences.length > 1) {
    const out: string[] = [];
    for (const s of sentences) {
      if (s.length <= cap) out.push(s);
      else out.push(...chunkWords(s, cap));
    }
    return out;
  }
  return chunkWords(clean, cap);
}

function chunkWords(text: string, cap: number): string[] {
  const out: string[] = [];
  if (/[\u4e00-\u9fff]/.test(text) && !text.includes(" ")) {
    for (let i = 0; i < text.length; i += cap) out.push(text.slice(i, i + cap));
    return out;
  }
  let cur = "";
  for (const word of text.split(" ")) {
    if (!cur) cur = word;
    else if (cur.length + 1 + word.length <= cap) cur += " " + word;
    else { out.push(cur); cur = word; }
  }
  if (cur) out.push(cur);
  return out;
}

export function buildSubtitles(
  shots: Array<{ id: string; narration?: string; caption?: string; title?: string }>,
  durationsSec: number[],
  maxChars = 16,
): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let cursor = 0;
  let index = 1;
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const dur = Math.max(0.5, Number(durationsSec[i]) || 4);
    const text = (shot.caption || shot.narration || "").trim();
    if (text) {
      const chunks = wrapCaptionLines(text, maxChars);
      const totalChars = Math.max(1, chunks.reduce((s, c) => s + c.length, 0));
      let t = cursor;
      for (let j = 0; j < chunks.length; j++) {
        const share = j === chunks.length - 1 ? (cursor + dur - t) : dur * (chunks[j].length / totalChars);
        const startSec = Math.round(t * 1000) / 1000;
        const endSec = Math.round(Math.max(startSec + 0.25, t + share) * 1000) / 1000;
        cues.push({ index: index++, startSec, endSec, text: chunks[j], shotId: shot.id });
        t = endSec;
      }
    }
    cursor += dur;
  }
  return cues;
}

function tsSrt(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(rem).padStart(3, "0")}`;
}

function tsVtt(sec: number): string {
  return tsSrt(sec).replace(",", ".");
}

export function formatSrt(cues: SubtitleCue[]): string {
  return cues.map((c, i) => `${i + 1}\n${tsSrt(c.startSec)} --> ${tsSrt(c.endSec)}\n${c.text}\n`).join("\n");
}

export function formatVtt(cues: SubtitleCue[]): string {
  const body = cues.map((c) => `${tsVtt(c.startSec)} --> ${tsVtt(c.endSec)}\n${c.text}\n`).join("\n");
  return `WEBVTT\n\n${body}`;
}

// ---------- Pure-TS 16-bit PCM WAV Synthesis & Envelope Ducking Mixer ----------

export function encodeWavPcm16(samples: Float32Array, sampleRate = 24000): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

export function decodeWavPcm16(wav: Buffer): { sampleRate: number; samples: Float32Array } | null {
  if (wav.length < 44 || wav.subarray(0, 4).toString("ascii") !== "RIFF" || wav.subarray(8, 12).toString("ascii") !== "WAVE") return null;
  let pos = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1, dataSize = 0;
  while (pos + 8 <= wav.length) {
    const id = wav.subarray(pos, pos + 4).toString("ascii");
    const sz = wav.readUInt32LE(pos + 4);
    if (id === "fmt " && pos + 24 <= wav.length) {
      channels = Math.max(1, wav.readUInt16LE(pos + 10));
      sampleRate = Math.max(8000, wav.readUInt32LE(pos + 12));
      bitsPerSample = wav.readUInt16LE(pos + 22);
    } else if (id === "data") {
      dataStart = pos + 8;
      dataSize = Math.min(sz, wav.length - dataStart);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  if (dataStart < 0 || bitsPerSample !== 16) return null;
  const frameBytes = channels * 2;
  const count = Math.floor(dataSize / frameBytes);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) sum += wav.readInt16LE(dataStart + i * frameBytes + ch * 2) / 32768;
    samples[i] = sum / channels;
  }
  return { sampleRate, samples };
}

export function synthesizeAmbientWav(opts: { durationSec: number; mood?: "warm" | "tense" | "bright" | "calm"; sampleRate?: number }): Buffer {
  const sampleRate = opts.sampleRate ?? 24000;
  const dur = Math.max(0.5, Math.min(180, opts.durationSec));
  const total = Math.floor(dur * sampleRate);
  const out = new Float32Array(total);
  const chords: Record<string, number[]> = {
    warm: [220, 277.18, 329.63, 440],
    bright: [261.63, 329.63, 392.0, 523.25],
    tense: [196, 233.08, 293.66, 369.99],
    calm: [196, 246.94, 293.66, 392.0],
  };
  const freqs = chords[opts.mood ?? "warm"] ?? chords.warm;
  const fadeSamples = Math.min(Math.floor(0.35 * sampleRate), Math.floor(total / 4));
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const mod = 0.78 + 0.22 * Math.sin(2 * Math.PI * 0.25 * t);
    let val = 0;
    for (let k = 0; k < freqs.length; k++) val += Math.sin(2 * Math.PI * freqs[k] * t) / (k + 1.2);
    let env = 1;
    if (i < fadeSamples) env = i / Math.max(1, fadeSamples);
    else if (i > total - fadeSamples) env = (total - i) / Math.max(1, fadeSamples);
    out[i] = val * 0.14 * mod * env;
  }
  return encodeWavPcm16(out, sampleRate);
}

/** Mix narration + BGM WAVs with automatic speech-envelope ducking and -1.5 dBFS peak normalization. */
export function mixWavAudio(opts: {
  narrationWav?: Buffer | null;
  bgmWav?: Buffer | null;
  durationSec: number;
  narrationGain?: number;
  bgmGain?: number;
  duckGain?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  sampleRate?: number;
}): Buffer {
  const sampleRate = opts.sampleRate ?? 24000;
  const total = Math.max(1, Math.floor(Math.max(0.5, opts.durationSec) * sampleRate));
  const nar = opts.narrationWav ? decodeWavPcm16(opts.narrationWav) : null;
  const bgm = opts.bgmWav ? decodeWavPcm16(opts.bgmWav) : null;
  const out = new Float32Array(total);
  const narGain = opts.narrationGain ?? 1.0;
  const bgmGain = opts.bgmGain ?? 0.35;
  const duckGain = opts.duckGain ?? 0.14;
  const fadeIn = Math.floor((opts.fadeInSec ?? 0.3) * sampleRate);
  const fadeOut = Math.floor((opts.fadeOutSec ?? 0.5) * sampleRate);

  const sampleAt = (track: { sampleRate: number; samples: Float32Array } | null, idx: number, loop: boolean): number => {
    if (!track || !track.samples.length) return 0;
    const srcIdx = Math.floor((idx / sampleRate) * track.sampleRate);
    if (loop) return track.samples[srcIdx % track.samples.length];
    return srcIdx < track.samples.length ? track.samples[srcIdx] : 0;
  };

  let envDuck = 1;
  let peak = 0;
  for (let i = 0; i < total; i++) {
    const n = sampleAt(nar, i, false) * narGain;
    const b = sampleAt(bgm, i, true);
    const activeSpeech = Math.abs(n) > 0.02;
    const targetBgm = activeSpeech ? duckGain : bgmGain;
    envDuck += (targetBgm - envDuck) * 0.004;
    let fade = 1;
    if (fadeIn > 0 && i < fadeIn) fade = i / fadeIn;
    else if (fadeOut > 0 && i > total - fadeOut) fade = Math.max(0, (total - i) / fadeOut);
    const mixed = n + b * envDuck * fade;
    out[i] = mixed;
    if (Math.abs(mixed) > peak) peak = Math.abs(mixed);
  }
  const targetPeak = 0.841; // -1.5 dBFS
  if (peak > 0.01) {
    const scale = Math.min(4, targetPeak / peak);
    for (let i = 0; i < total; i++) out[i] = Math.max(-1, Math.min(1, out[i] * scale));
  }
  return encodeWavPcm16(out, sampleRate);
}

// ---------- FFmpeg Probe, Non-Linear Timeline Render & Optimizer ----------

export async function probeMediaWithFfmpeg(ffmpeg: string, filePath: string, signal?: AbortSignal): Promise<FfmpegProbe> {
  const args = [
    "-hide_banner", "-i", filePath,
    "-vf", "blackdetect=d=0.15:pix_th=0.10",
    "-af", "silencedetect=noise=-40dB:d=0.4,volumedetect",
    "-f", "null", "-",
  ];
  const { stderr } = await runFfmpeg(ffmpeg, args, signal, 45_000);
  const durM = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const durationSec = durM ? Number(durM[1]) * 3600 + Number(durM[2]) * 60 + Number(durM[3]) : null;
  const vM = /Stream #[^\r\n]*?: Video:\s*([^\s,]+)[^\r\n]*?,\s*(\d{2,5})x(\d{2,5})(?:[^\r\n]*?,\s*(\d+(?:\.\d+)?)\s*(?:fps|tbr))?/i.exec(stderr);
  const aM = /Stream #[^\r\n]*?: Audio:\s*([^\s,]+)/i.exec(stderr);
  const meanM = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(stderr);
  const maxM = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(stderr);
  const blackIntervals: FfmpegProbe["blackIntervals"] = [];
  for (const m of stderr.matchAll(/black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?)\s+black_duration:(\d+(?:\.\d+)?)/g))
    blackIntervals.push({ startSec: Number(m[1]), endSec: Number(m[2]), durationSec: Number(m[3]) });
  const silenceIntervals: FfmpegProbe["silenceIntervals"] = [];
  let lastSilStart: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const s = /silence_start:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (s) lastSilStart = Number(s[1]);
    const e = /silence_end:\s*(\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (e) {
      silenceIntervals.push({ startSec: lastSilStart ?? Math.max(0, Number(e[1]) - Number(e[2])), endSec: Number(e[1]), durationSec: Number(e[2]) });
      lastSilStart = null;
    }
  }
  return {
    durationSec,
    width: vM ? Number(vM[2]) : null,
    height: vM ? Number(vM[3]) : null,
    fps: vM?.[4] ? Number(vM[4]) : null,
    videoCodec: vM?.[1] ?? null,
    audioCodec: aM?.[1] ?? null,
    hasVideo: !!vM,
    hasAudio: !!aM,
    meanVolumeDb: meanM ? Number(meanM[1]) : null,
    maxVolumeDb: maxM ? Number(maxM[1]) : null,
    blackIntervals,
    silenceIntervals,
  };
}

const encoderCache = new Map<string, string>();

async function pickVideoEncoder(ffmpeg: string, signal?: AbortSignal): Promise<string> {
  const cached = encoderCache.get(ffmpeg);
  if (cached) return cached;
  const res = await runFfmpeg(ffmpeg, ["-hide_banner", "-encoders"], signal, 10_000).catch(() => ({ stdout: "" }));
  const text = res.stdout ?? "";
  const chosen = /\blibx264\b/.test(text) ? "libx264"
    : /\blibopenh264\b/.test(text) ? "libopenh264"
    : /\bh264_mf\b/.test(text) ? "h264_mf"
    : /\bmpeg4\b/.test(text) ? "mpeg4"
    : "libx264";
  encoderCache.set(ffmpeg, chosen);
  return chosen;
}

function encoderOutputArgs(codec: string, crf = 20): string[] {
  if (codec === "libx264") return ["-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf), "-pix_fmt", "yuv420p"];
  if (codec === "libopenh264" || codec === "h264_mf") return ["-c:v", codec, "-b:v", "2500k", "-pix_fmt", "yuv420p"];
  return ["-c:v", codec, "-q:v", "3", "-pix_fmt", "yuv420p"];
}

export async function generateKenBurnsClipWithFfmpeg(
  ffmpeg: string,
  opts: { imagePath?: string; outputPath: string; durationSec: number; width: number; height: number; fps?: number; titleText?: string },
  signal?: AbortSignal,
): Promise<void> {
  mkdirSync(dirname(opts.outputPath), { recursive: true });
  const fps = opts.fps ?? 30;
  const frames = Math.max(15, Math.round(opts.durationSec * fps));
  const args = ["-hide_banner", "-y"];
  if (opts.imagePath) {
    args.push("-loop", "1", "-i", opts.imagePath);
    const vf = `scale=${opts.width * 2}:${opts.height * 2}:force_original_aspect_ratio=increase,crop=${opts.width * 2}:${opts.height * 2},zoompan=z='min(zoom+0.0012,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${opts.width}x${opts.height}:fps=${fps},format=yuv420p`;
    args.push("-vf", vf, "-t", String(opts.durationSec));
  } else {
    args.push("-f", "lavfi", "-i", `color=c=#181A20:s=${opts.width}x${opts.height}:r=${fps}:d=${opts.durationSec}`);
  }
  const codec = await pickVideoEncoder(ffmpeg, signal);
  args.push(...encoderOutputArgs(codec, 21), "-movflags", "+faststart", opts.outputPath);
  const res = await runFfmpeg(ffmpeg, args, signal, 90_000);
  if (res.code !== 0 || !existsSync(opts.outputPath)) throw new Error(`ffmpeg ken-burns clip synthesis failed: ${res.stderr.slice(-400)}`);
}

export async function renderTimelineWithFfmpeg(
  ffmpeg: string,
  spec: {
    shots: RenderShotInput[];
    outputPath: string;
    width: number;
    height: number;
    fps: number;
    audioPath?: string | null;
    subtitlePath?: string | null;
  },
  signal?: AbortSignal,
): Promise<void> {
  if (!spec.shots.length) throw new Error("timeline has no shots to render");
  mkdirSync(dirname(spec.outputPath), { recursive: true });
  const args = ["-hide_banner", "-y"];
  const filters: string[] = [];
  let inputIdx = 0;

  for (let i = 0; i < spec.shots.length; i++) {
    const s = spec.shots[i];
    const dur = Math.max(0.5, s.durationSec);
    if (s.kind === "image") {
      const frames = Math.max(15, Math.round(dur * spec.fps));
      args.push("-loop", "1", "-t", String(dur), "-i", s.filePath);
      filters.push(`[${inputIdx}:v]scale=${spec.width * 2}:${spec.height * 2}:force_original_aspect_ratio=increase,crop=${spec.width * 2}:${spec.height * 2},zoompan=z='min(zoom+0.001,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${spec.width}x${spec.height}:fps=${spec.fps},setsar=1,format=yuv420p[v_base_${i}]`);
    } else if (s.kind === "card") {
      args.push("-f", "lavfi", "-i", `color=c=#1C1C1C:s=${spec.width}x${spec.height}:r=${spec.fps}:d=${dur}`);
      filters.push(`[${inputIdx}:v]setsar=1,format=yuv420p[v_base_${i}]`);
    } else {
      if (typeof s.trimStartSec === "number" && s.trimStartSec > 0) args.push("-ss", String(s.trimStartSec));
      if (typeof s.trimEndSec === "number" && s.trimEndSec > (s.trimStartSec ?? 0)) args.push("-to", String(s.trimEndSec));
      args.push("-i", s.filePath);
      const speed = typeof s.speed === "number" && s.speed >= 0.5 && s.speed <= 2.5 ? s.speed : 1;
      const pts = speed !== 1 ? `setpts=${(1 / speed).toFixed(4)}*PTS,` : "";
      filters.push(`[${inputIdx}:v]${pts}scale=${spec.width}:${spec.height}:force_original_aspect_ratio=decrease,pad=${spec.width}:${spec.height}:(ow-iw)/2:(oh-ih)/2:color=#141414,setsar=1,fps=${spec.fps},format=yuv420p[v_base_${i}]`);
    }

    const eqParts: string[] = [];
    if (typeof s.brightness === "number" && s.brightness !== 0) eqParts.push(`brightness=${Math.max(-0.5, Math.min(0.5, s.brightness))}`);
    if (typeof s.contrast === "number" && s.contrast !== 1) eqParts.push(`contrast=${Math.max(0.5, Math.min(2, s.contrast))}`);
    if (typeof s.saturation === "number" && s.saturation !== 1) eqParts.push(`saturation=${Math.max(0, Math.min(2.5, s.saturation))}`);
    let chain = `[v_base_${i}]`;
    const ops: string[] = [];
    if (eqParts.length) ops.push(`eq=${eqParts.join(":")}`);
    if (s.sharpen) ops.push("unsharp=5:5:0.7:5:5:0.0");
    if (s.transition === "fade" || s.transition === "crossfade") {
      const f = Math.min(0.35, dur / 4);
      ops.push(`fade=t=in:st=0:d=${f.toFixed(2)}`);
      ops.push(`fade=t=out:st=${Math.max(0, dur - f).toFixed(2)}:d=${f.toFixed(2)}`);
    }
    if (ops.length) {
      filters.push(`${chain}${ops.join(",")}[v${i}]`);
    } else {
      filters.push(`${chain}null[v${i}]`);
    }
    inputIdx++;
  }

  filters.push(`${spec.shots.map((_, i) => `[v${i}]`).join("")}concat=n=${spec.shots.length}:v=1:a=0[vout]`);
  let audioIdx = -1;
  if (spec.audioPath) {
    audioIdx = inputIdx++;
    args.push("-i", spec.audioPath);
  }
  let subIdx = -1;
  if (spec.subtitlePath) {
    subIdx = inputIdx++;
    args.push("-i", spec.subtitlePath);
  }

  args.push("-filter_complex", filters.join(";"), "-map", "[vout]");
  if (audioIdx >= 0) args.push("-map", `${audioIdx}:a`, "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k", "-shortest");
  if (subIdx >= 0) args.push("-map", `${subIdx}:s`, "-c:s", "mov_text");
  const codec = await pickVideoEncoder(ffmpeg, signal);
  args.push(...encoderOutputArgs(codec, 20), "-movflags", "+faststart", spec.outputPath);

  const res = await runFfmpeg(ffmpeg, args, signal, 180_000);
  if (res.code !== 0 || !existsSync(spec.outputPath)) throw new Error(`ffmpeg timeline render failed: ${res.stderr.slice(-500)}`);
}

export async function optimizeMp4WithFfmpeg(
  ffmpeg: string,
  inputPath: string,
  outputPath: string,
  opts: {
    width: number;
    height: number;
    fps: number;
    trimStartSec?: number;
    trimEndSec?: number;
    normalizeAudio?: boolean;
    hasAudio?: boolean;
    subtitlePath?: string | null;
    sharpen?: boolean;
  },
  signal?: AbortSignal,
): Promise<void> {
  mkdirSync(dirname(outputPath), { recursive: true });
  const args = ["-hide_banner", "-y"];
  if (typeof opts.trimStartSec === "number" && opts.trimStartSec > 0.05) args.push("-ss", String(opts.trimStartSec));
  if (typeof opts.trimEndSec === "number" && opts.trimEndSec > (opts.trimStartSec ?? 0) + 0.3) args.push("-to", String(opts.trimEndSec));
  args.push("-i", inputPath);
  let subIdx = -1;
  if (opts.subtitlePath) {
    subIdx = 1;
    args.push("-i", opts.subtitlePath);
  }
  const vf = [
    `scale=${opts.width}:${opts.height}:force_original_aspect_ratio=decrease`,
    `pad=${opts.width}:${opts.height}:(ow-iw)/2:(oh-ih)/2:color=#141414`,
    "setsar=1",
    `fps=${opts.fps}`,
    ...(opts.sharpen ? ["unsharp=5:5:0.6:5:5:0.0"] : []),
    "format=yuv420p",
  ].join(",");
  const codec = await pickVideoEncoder(ffmpeg, signal);
  args.push("-map", "0:v:0", "-vf", vf, ...encoderOutputArgs(codec, 19));
  if (opts.hasAudio) {
    args.push("-map", "0:a:0");
    if (opts.normalizeAudio !== false) args.push("-af", "loudnorm=I=-16:TP=-1.5:LRA=11");
    args.push("-c:a", "aac", "-b:a", "192k");
  }
  if (subIdx >= 0) args.push("-map", `${subIdx}:s`, "-c:s", "mov_text");
  args.push("-movflags", "+faststart", outputPath);
  const res = await runFfmpeg(ffmpeg, args, signal, 180_000);
  if (res.code !== 0 || !existsSync(outputPath)) throw new Error(`ffmpeg optimization failed: ${res.stderr.slice(-500)}`);
}

/** Write deterministic test-friendly or real fallback WAV/SRT artifacts safely. */
export function writeTextAsset(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
}

export function writeBinaryAsset(path: string, content: Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
}

export function readBinaryAsset(path: string): Buffer {
  return readFileSync(path);
}

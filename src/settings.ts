import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./fs/atomic.ts";

export interface SettingsValues {
  theme: "system" | "light" | "dark";
  language: "zh-CN" | "en";
  font: "system" | "sans" | "serif" | "mono" | "dyslexic";
  fontSize: number;
  serverName: string;
}

export interface SettingsSnapshot {
  revision: number;
  updated: number;
  values: SettingsValues;
}

export class SettingsError extends Error {
  readonly status: 400 | 409 | 428 | 500;
  readonly current?: SettingsSnapshot;

  constructor(status: SettingsError["status"], message: string, current?: SettingsSnapshot) {
    super(message);
    this.name = "SettingsError";
    this.status = status;
    if (current !== undefined) this.current = current;
  }
}

const VALUE_KEYS = ["theme", "language", "font", "fontSize", "serverName"] as const;

function defaults(): SettingsSnapshot {
  return {
    revision: 0,
    updated: 0,
    values: { theme: "system", language: "zh-CN", font: "system", fontSize: 15, serverName: "我的 Crane" },
  };
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function invalid(message: string): never { throw new SettingsError(400, message); }

function validatePatch(input: unknown): Partial<SettingsValues> {
  if (!plainObject(input)) invalid("Settings patch must be a plain object.");
  const patch: Partial<SettingsValues> = {};
  // Inspect every own key (including symbols/non-enumerable keys), without invoking getters.
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) invalid("Settings must contain only data fields.");
    const value: unknown = descriptor.value;
    switch (key) {
      case "theme":
        if (value !== "system" && value !== "light" && value !== "dark") invalid("theme must be system, light or dark.");
        patch.theme = value;
        break;
      case "language":
        if (value !== "zh-CN" && value !== "en") invalid("language must be zh-CN or en.");
        patch.language = value;
        break;
      case "font":
        if (value !== "system" && value !== "sans" && value !== "serif" && value !== "mono" && value !== "dyslexic") invalid("font must be system, sans, serif, mono or dyslexic.");
        patch.font = value;
        break;
      case "fontSize":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 12 || value > 20) invalid("fontSize must be an integer from 12 to 20.");
        patch.fontSize = value;
        break;
      case "serverName": {
        if (typeof value !== "string") invalid("serverName must be a string.");
        const name = value.trim();
        if (name.length < 1 || name.length > 60) invalid("serverName must contain 1 to 60 characters after trimming.");
        patch.serverName = name;
        break;
      }
      default: invalid("Unknown settings field.");
    }
  }
  return patch;
}

/** Shared UI preferences only; no credentials, filesystem paths or execution options. */
export class SettingsStore {
  private readonly file: string;

  constructor(home: string) { this.file = join(home, "settings.json"); }

  read(): SettingsSnapshot {
    let bytes: Buffer;
    try { bytes = readFileSync(this.file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults();
      throw new SettingsError(500, "Unable to read settings.json; check the file before saving.");
    }
    try {
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!plainObject(data) || Object.keys(data).length !== 3
        || !["revision", "updated", "values"].every((key) => Object.hasOwn(data, key))
        || !nonnegativeInteger(data.revision) || !nonnegativeInteger(data.updated)) {
        throw new Error("Invalid settings snapshot.");
      }
      const values = validatePatch(data.values);
      if (!VALUE_KEYS.every((key) => Object.hasOwn(values, key))
        || values.serverName !== (data.values as Record<string, unknown>).serverName) {
        throw new Error("Incomplete or noncanonical settings values.");
      }
      return { revision: data.revision, updated: data.updated, values: values as SettingsValues };
    } catch {
      // Never expose the parser's input excerpt, an OS path, or a partly validated snapshot.
      throw new SettingsError(500, "Stored settings are invalid; repair settings.json before saving.");
    }
  }

  update(expectedRevision: unknown, patch: unknown): SettingsSnapshot {
    if (expectedRevision === undefined) throw new SettingsError(428, "A settings revision is required.");
    if (!nonnegativeInteger(expectedRevision)) invalid("Settings revision must be a nonnegative safe integer.");
    const changes = validatePatch(patch);
    // No cached snapshots or async gap: comparison and atomic replacement run in one server turn.
    const current = this.read();
    if (expectedRevision !== current.revision) {
      throw new SettingsError(409, "Settings changed; reload the current revision before saving.", current);
    }
    if (VALUE_KEYS.every((key) => !Object.hasOwn(changes, key) || changes[key] === current.values[key])) return current;
    if (current.revision === Number.MAX_SAFE_INTEGER || current.updated === Number.MAX_SAFE_INTEGER) {
      throw new SettingsError(500, "Settings revision or timestamp limit reached.");
    }
    const next: SettingsSnapshot = {
      revision: current.revision + 1,
      updated: Math.max(Date.now(), current.updated + 1),
      values: { ...current.values, ...changes },
    };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeJsonAtomic(this.file, next);
    } catch {
      throw new SettingsError(500, "Unable to save settings.json; check storage and retry.");
    }
    return next;
  }
}

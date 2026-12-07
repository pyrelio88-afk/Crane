export type E2EPhase = "A" | "B";

export interface E2EConfig {
  readonly appName: string;
  readonly storagePrefix: string;
  readonly legacyStoragePrefix: string;
  readonly dataDirNames: readonly string[];
  readonly uriScheme: string;
  readonly legacyUriScheme: string;
  readonly secretEntropy: string;
  readonly secretFormat: string;
  readonly backupFormat: string;
  readonly electronPartitionPrefix: string;
  readonly phase: E2EPhase;
}

function parsePhase(raw: string | undefined): E2EPhase {
  if (raw === undefined || raw.trim() === "") return "A";
  const normalized = raw.trim().toUpperCase();
  if (normalized === "A" || normalized === "B") return normalized;
  throw new Error(`Invalid CRANE_E2E_TARGET_PHASE value: ${JSON.stringify(raw)} (expected "A" or "B")`);
}

function nonEmpty(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}

function parseDataDirs(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim().length === 0) return [".crane"];
  const items = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : [".crane"];
}

export function resolveE2EConfig(env: NodeJS.ProcessEnv = process.env): E2EConfig {
  return {
    appName: nonEmpty(env.CRANE_E2E_APP_NAME, "Crane"),
    storagePrefix: nonEmpty(env.CRANE_E2E_STORAGE_PREFIX, "crane_"),
    legacyStoragePrefix: nonEmpty(env.CRANE_E2E_LEGACY_STORAGE_PREFIX, "crane_"),
    dataDirNames: parseDataDirs(env.CRANE_E2E_DATA_DIRS),
    uriScheme: nonEmpty(env.CRANE_E2E_URI_SCHEME, "crane"),
    legacyUriScheme: nonEmpty(env.CRANE_E2E_LEGACY_URI_SCHEME, "crane"),
    secretEntropy: nonEmpty(env.CRANE_E2E_SECRET_ENTROPY, "crane-secrets:v1:dpapi-current-user"),
    secretFormat: nonEmpty(env.CRANE_E2E_SECRET_FORMAT, "crane-secrets"),
    backupFormat: nonEmpty(env.CRANE_E2E_BACKUP_FORMAT, "crane-bot-workspace"),
    electronPartitionPrefix: nonEmpty(env.CRANE_E2E_PARTITION_PREFIX, "persist:crane-bot-"),
    phase: parsePhase(env.CRANE_E2E_TARGET_PHASE),
  };
}

export const E2E_CONFIG: E2EConfig = resolveE2EConfig(process.env);

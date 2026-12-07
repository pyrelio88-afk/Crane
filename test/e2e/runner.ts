import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { E2EPhase } from "./support/config.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, "..", "..");
const FEATURE_COUNT = 25;

type TierFilter = "1" | "2" | "3" | "4" | "all";

interface CliOptions {
  phase: E2EPhase;
  tier: TierFilter;
  filter: string | null;
  concurrency: number;
  jsonOut: string | null;
  mdOut: string | null;
}

interface NdjsonRecord {
  event: "test:pass" | "test:fail";
  name: string;
  nesting: number;
  testId: number;
  parentId: number;
  hasEntryFile: boolean;
  skip: boolean | string;
  todo: boolean | string;
  file?: string;
  durationMs: number;
  isSuite: boolean;
  error?: string;
}

interface FeatureTally {
  feature: string;
  tier1: number;
  tier2: number;
  tier3: number;
  tier4: number;
  passed: number;
  failed: number;
  skipped: number;
}

interface SummaryReport {
  phase: E2EPhase;
  tier: TierFilter;
  filter: string | null;
  concurrency: number;
  files: string[];
  totals: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    tier1: number;
    tier2: number;
    tier3: number;
    tier4: number;
    untagged: number;
    durationMs: number;
  };
  thresholdFailures: string[];
  features: FeatureTally[];
  failures: Array<{ name: string; file?: string; error?: string }>;
  exitCode: number;
}

const NDJSON_REPORTER_SOURCE = `
export default async function* reporter(source) {
  for await (const event of source) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      const d = event.data ?? {};
      const record = {
        event: event.type,
        name: String(d.name ?? ""),
        nesting: Number(d.nesting ?? 0),
        testId: Number(d.testId ?? 0),
        parentId: Number(d.parentId ?? 0),
        hasEntryFile: Boolean(d.entryFile),
        skip: d.skip ?? false,
        todo: d.todo ?? false,
        file: d.file,
        durationMs: Number(d.details?.duration_ms ?? 0),
        isSuite: d.details?.type === "suite",
        error:
          event.type === "test:fail"
            ? String(
                d.details?.error?.cause?.message ??
                  d.details?.error?.message ??
                  d.details?.error?.cause ??
                  d.details?.error ??
                  "failed",
              )
            : undefined,
      };
      yield JSON.stringify(record) + "\\n";
    }
  }
}
`;

const NDJSON_REPORTER_DATA_URL = `data:text/javascript,${encodeURIComponent(NDJSON_REPORTER_SOURCE)}`;

function parseArgs(argv: string[]): CliOptions {
  let phase: E2EPhase = (process.env.CRANE_E2E_TARGET_PHASE?.toUpperCase() === "B" ? "B" : "A");
  let tier: TierFilter = "all";
  let filter: string | null = null;
  let concurrency = process.platform === "win32" ? 2 : 4;
  let jsonOut: string | null = null;
  let mdOut: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--phase") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --phase");
      const val = argv[++i].toUpperCase();
      if (val !== "A" && val !== "B") throw new Error(`Invalid --phase: ${val}`);
      phase = val;
    } else if (arg === "--tier") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --tier");
      const val = argv[++i].toLowerCase();
      if (val !== "1" && val !== "2" && val !== "3" && val !== "4" && val !== "all") {
        throw new Error(`Invalid --tier: ${val}`);
      }
      tier = val;
    } else if (arg === "--filter") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --filter");
      const val = argv[++i];
      if (val.length === 0) throw new Error("Invalid --filter: pattern must not be empty");
      filter = val;
    } else if (arg === "--concurrency") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --concurrency");
      const num = Number(argv[++i]);
      if (!Number.isInteger(num) || num <= 0) throw new Error(`Invalid --concurrency: ${argv[i]}`);
      concurrency = num;
    } else if (arg === "--json") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --json");
      jsonOut = argv[++i];
    } else if (arg === "--md") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --md");
      mdOut = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node --experimental-strip-types --no-warnings test/e2e/runner.ts [--phase A|B] [--tier 1|2|3|4|all] [--filter <pattern>] [--concurrency <n>] [--json <path>] [--md <path>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { phase, tier, filter, concurrency, jsonOut, mdOut };
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildFilterRegexSource(pattern: string, hasTier: boolean): string {
  const slashMatch = /^\/(.+)\/([a-z]*)$/i.exec(pattern);
  if (!slashMatch) {
    return escapeRegex(pattern);
  }
  const [, body, rawFlags] = slashMatch;
  try {
    new RegExp(body, rawFlags);
  } catch (err) {
    throw new Error(`Invalid --filter regex ${pattern}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (rawFlags.includes("u") || rawFlags.includes("v")) {
    if (hasTier) {
      throw new Error(`--filter regex flags 'u'/'v' cannot be combined with --tier (${pattern})`);
    }
    return pattern;
  }
  const inlineFlags = [...new Set(rawFlags.split(""))]
    .filter((f) => f === "i" || f === "m" || f === "s")
    .join("");
  return inlineFlags ? `(?${inlineFlags}:${body})` : `(?:${body})`;
}

function buildTestNamePattern(tier: TierFilter, filter: string | null): string | null {
  const tierPart = tier === "all" ? null : `\\[F\\d+-T${tier}-\\d+\\]`;
  if (!filter) return tierPart;
  const filterPart = buildFilterRegexSource(filter, tierPart !== null);
  if (tierPart) return `(?=.*${tierPart})(?=.*${filterPart})`;
  return filterPart;
}

function discoverTestFiles(): string[] {
  return readdirSync(E2E_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => join(E2E_DIR, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

function parseNdjson(raw: string): { records: NdjsonRecord[]; suiteFailures: NdjsonRecord[] } {
  const allRecords: NdjsonRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      allRecords.push(JSON.parse(trimmed) as NdjsonRecord);
    } catch {
      // ignore non-JSON lines
    }
  }

  const byKey = new Map<string, NdjsonRecord>();
  const failingParentKeys = new Set<string>();
  for (const rec of allRecords) {
    if (rec.testId > 0) {
      byKey.set(`${rec.file ?? ""}\0${rec.testId}`, rec);
    }
    if (rec.event === "test:fail" && rec.parentId > 0) {
      failingParentKeys.add(`${rec.file ?? ""}\0${rec.parentId}`);
    }
  }

  const hasNonSuiteParent = (rec: NdjsonRecord): boolean =>
    rec.parentId > 0 && byKey.get(`${rec.file ?? ""}\0${rec.parentId}`)?.isSuite === false;

  for (const rec of allRecords) {
    if (rec.event === "test:fail" && hasNonSuiteParent(rec) && rec.error) {
      const parent = byKey.get(`${rec.file ?? ""}\0${rec.parentId}`);
      if (parent && parent.event === "test:fail" && (!parent.error || /subtest/i.test(parent.error))) {
        parent.error = `${rec.name}: ${rec.error}`;
      }
    }
  }

  const records = allRecords.filter(
    (rec) => !rec.isSuite && !(rec.event === "test:pass" && !rec.hasEntryFile) && !hasNonSuiteParent(rec),
  );
  const suiteFailures = allRecords.filter(
    (rec) =>
      rec.isSuite &&
      rec.event === "test:fail" &&
      !failingParentKeys.has(`${rec.file ?? ""}\0${rec.testId}`),
  );
  return { records, suiteFailures };
}

function formatMarkdown(summary: SummaryReport): string {
  const lines: string[] = [
    `## E2E Runner Summary (Phase ${summary.phase}, Tier ${summary.tier})`,
    "",
    `- **Files**: ${summary.files.length}`,
    `- **Total**: ${summary.totals.total} | **Passed**: ${summary.totals.passed} | **Failed**: ${summary.totals.failed} | **Skipped**: ${summary.totals.skipped}`,
    `- **Tiers**: T1=${summary.totals.tier1}, T2=${summary.totals.tier2}, T3=${summary.totals.tier3}, T4=${summary.totals.tier4}, Untagged=${summary.totals.untagged}`,
    `- **Duration**: ${(summary.totals.durationMs / 1000).toFixed(2)}s`,
    `- **Exit Code**: ${summary.exitCode}`,
  ];

  if (summary.thresholdFailures.length > 0) {
    lines.push("", "### Gate / Threshold Failures");
    for (const msg of summary.thresholdFailures) lines.push(`- ${msg}`);
  }
  if (summary.failures.length > 0) {
    lines.push("", "### Test Failures");
    for (const f of summary.failures) {
      lines.push(`- \`${f.name}\`${f.error ? `: ${f.error}` : ""}`);
    }
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const files = discoverTestFiles();
  if (files.length === 0) {
    throw new Error(`No *.test.ts files found in ${E2E_DIR}`);
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "crane-e2e-runner-"));
  const ndjsonPath = join(tmpDir, "events.ndjson");
  const namePattern = buildTestNamePattern(opts.tier, opts.filter);

  const nodeArgs = [
    "--experimental-strip-types",
    "--no-warnings",
    "--test",
    `--test-concurrency=${opts.concurrency}`,
    ...(namePattern ? [`--test-name-pattern=${namePattern}`] : []),
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    `--test-reporter=${NDJSON_REPORTER_DATA_URL}`,
    `--test-reporter-destination=${ndjsonPath}`,
    ...files,
  ];

  const startedAt = Date.now();
  let childExitCode = 1;

  try {
    childExitCode = await new Promise<number>((resolveRun) => {
      const child = spawn(process.execPath, nodeArgs, {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CRANE_E2E_TARGET_PHASE: opts.phase,
        },
        stdio: "inherit",
        windowsHide: true,
      });
      child.on("close", (code) => resolveRun(code ?? 1));
      child.on("error", () => resolveRun(1));
    });

    const rawNdjson = existsSync(ndjsonPath) ? readFileSync(ndjsonPath, "utf8") : "";
    const { records, suiteFailures } = parseNdjson(rawNdjson);

    const featureMap = new Map<string, FeatureTally>();
    for (let f = 1; f <= FEATURE_COUNT; f++) {
      const key = `F${f}`;
      featureMap.set(key, { feature: key, tier1: 0, tier2: 0, tier3: 0, tier4: 0, passed: 0, failed: 0, skipped: 0 });
    }

    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let tier1 = 0;
    let tier2 = 0;
    let tier3 = 0;
    let tier4 = 0;
    let untagged = 0;
    const failures: Array<{ name: string; file?: string; error?: string }> = [];

    const idPattern = /\[F(\d+)-T([1-4])-(\d+)\]/;

    for (const rec of records) {
      const isSkipped = Boolean(rec.skip) || Boolean(rec.todo);
      if (rec.event === "test:fail") {
        failed++;
        failures.push({ name: rec.name, file: rec.file, error: rec.error });
      } else if (isSkipped) {
        skipped++;
      } else {
        passed++;
      }

      const m = idPattern.exec(rec.name);
      if (!m) {
        untagged++;
        continue;
      }

      const fKey = `F${Number(m[1])}`;
      const tNum = Number(m[2]);
      if (tNum === 1) tier1++;
      else if (tNum === 2) tier2++;
      else if (tNum === 3) tier3++;
      else if (tNum === 4) tier4++;

      const entry = featureMap.get(fKey);
      if (entry) {
        if (tNum === 1) entry.tier1++;
        else if (tNum === 2) entry.tier2++;
        else if (tNum === 3) entry.tier3++;
        else if (tNum === 4) entry.tier4++;

        if (rec.event === "test:fail") entry.failed++;
        else if (isSkipped) entry.skipped++;
        else entry.passed++;
      }
    }

    for (const sf of suiteFailures) {
      failures.push({ name: sf.name, file: sf.file, error: sf.error });
    }

    const total = records.length;
    const thresholdFailures: string[] = [];

    if (total === 0) {
      thresholdFailures.push("Zero tests executed.");
    }
    if (opts.tier !== "all") {
      const selectedTierCount =
        opts.tier === "1" ? tier1 : opts.tier === "2" ? tier2 : opts.tier === "3" ? tier3 : tier4;
      if (selectedTierCount === 0) {
        thresholdFailures.push(`Tier ${opts.tier} count 0 (requested --tier ${opts.tier}).`);
      }
    }
    if (opts.phase === "B" && skipped > 0) {
      thresholdFailures.push(`Phase B forbids skipped tests (found ${skipped} skipped).`);
    }
    if (opts.phase === "B" && opts.tier === "all" && !opts.filter) {
      if (tier1 < 125) thresholdFailures.push(`Tier 1 count ${tier1} < 125`);
      if (tier2 < 125) thresholdFailures.push(`Tier 2 count ${tier2} < 125`);
      if (tier3 < 25) thresholdFailures.push(`Tier 3 count ${tier3} < 25`);
      if (tier4 < 13) thresholdFailures.push(`Tier 4 count ${tier4} < 13`);
      if (total < 288) thresholdFailures.push(`Total test count ${total} < 288`);
      for (const tally of featureMap.values()) {
        if (tally.tier1 < 5) thresholdFailures.push(`${tally.feature} Tier 1 count ${tally.tier1} < 5`);
        if (tally.tier2 < 5) thresholdFailures.push(`${tally.feature} Tier 2 count ${tally.tier2} < 5`);
      }
    }

    const exitCode = childExitCode !== 0 || failed > 0 || failures.length > 0 || thresholdFailures.length > 0 ? 1 : 0;

    const summary: SummaryReport = {
      phase: opts.phase,
      tier: opts.tier,
      filter: opts.filter,
      concurrency: opts.concurrency,
      files: files.map((f) => f.replace(REPO_ROOT + (process.platform === "win32" ? "\\" : "/"), "")),
      totals: {
        total,
        passed,
        failed,
        skipped,
        tier1,
        tier2,
        tier3,
        tier4,
        untagged,
        durationMs: Date.now() - startedAt,
      },
      thresholdFailures,
      features: [...featureMap.values()],
      failures,
      exitCode,
    };

    const md = formatMarkdown(summary);
    console.log(`\n${md}\n`);

    if (opts.jsonOut) {
      mkdirSync(dirname(resolve(opts.jsonOut)), { recursive: true });
      writeFileSync(resolve(opts.jsonOut), JSON.stringify(summary, null, 2), "utf8");
    }
    if (opts.mdOut) {
      mkdirSync(dirname(resolve(opts.mdOut)), { recursive: true });
      writeFileSync(resolve(opts.mdOut), md + "\n", "utf8");
    }

    process.exitCode = exitCode;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();

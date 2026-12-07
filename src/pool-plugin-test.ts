/**
 * POST /api/pool/:id/test for a provider that has no keys but a plugin (OAuth) account: one tiny real request
 * through the plugin host. Like every other way into the pool, an account whose 1:1 proxy is configured but
 * unreadable here is refused before anything is sent (RL1 修复复审 R-1, pool-guard.ts).
 */
import { slotBlockedReason } from "./pool-guard.ts";
import { redactText } from "./security/redact.ts";
import type { PluginHost } from "./plugins/host-worker.ts";
import type { ProviderVault, VaultAccount, VaultProvider } from "./vault.ts";

interface PluginTestResult {
  ok: boolean;
  ms: number;
  models: string[];
  error?: string;
}

export async function testPoolPluginAccount(
  host: Pick<PluginHost, "completeAccount">,
  vault: Pick<ProviderVault, "view">,
  p: VaultProvider,
  account: VaultAccount & { plugin: NonNullable<VaultAccount["plugin"]> },
): Promise<PluginTestResult> {
  // The account row of the pool view carries the same flag as its pool slot.
  const refused = slotBlockedReason(vault.view(p).accounts?.find((a) => a.id === account.id));
  if (refused) return { ok: false, ms: 0, models: p.models, error: refused };
  const t0 = Date.now();
  try {
    const testModel = p.defaultModel || p.models[0] || "default";
    await host.completeAccount(account.plugin.id, account.plugin.handle, {
      model: testModel,
      system: "",
      messages: [{ role: "user", content: "Reply OK" }],
      tools: [],
      maxTokens: 8,
      timeouts: { firstByteMs: 12_000, idleMs: 12_000, totalMs: 15_000 },
    });
    return { ok: true, ms: Date.now() - t0, models: p.models };
  } catch (e: any) {
    return { ok: false, ms: Date.now() - t0, models: p.models, error: redactText(String(e?.message ?? e)).slice(0, 200) }; // an echoed key or proxy URL never reaches the client (RB1 M-1)
  }
}

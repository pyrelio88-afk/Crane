import React, { useState } from "react";
import { apiFetch } from "../lib/api.ts";
import { ConfirmActionButton, InlineBanner } from "./InlineFeedback.tsx";
// Sent with the reset so the core knows the user went through the second confirmation step (one definition, shared with the core).
import { RESET_CONFIRMATION } from "../../../src/security/reset-confirmation.ts";

export { RESET_CONFIRMATION };
const RESET_WARNING =
  "本机无法解密这些已保存的凭证（可能来自另一台机器或另一个系统账号），因此也无法在其上重新登录。重置后，旧凭证会原样备份到 secrets/locked-backup-<时间>/，本机仍无法解密它们；之后需要重新填写 Key 或重新登录。";

/**
 * The way out of a locked credential store (RL1): only shown while the core reports locked stores,
 * and only acts after a two-step, danger-styled confirmation. Nothing is deleted or decrypted.
 */
export function LockedCredentialsReset({ stores, onReset }: { stores: unknown; onReset: () => void | Promise<unknown> }) {
  const [done, setDone] = useState<string | null>(null);
  const locked = Array.isArray(stores) ? stores.filter((s): s is string => typeof s === "string") : [];
  if (done) return <InlineBanner tone="success" message={`已重置本机凭证库，旧凭证已备份到 ${done}。请重新填写 Key 或重新登录。`} onDismiss={() => setDone(null)} />;
  if (!locked.length) return null;
  const reset = async () => {
    const result = await apiFetch<{ backupDir: string }>("/api/pool/reset-locked-credentials", {
      method: "POST",
      body: JSON.stringify({ confirm: RESET_CONFIRMATION }),
    });
    setDone(result.backupDir);
    await onReset();
  };
  return (
    <InlineBanner tone="warning">
      <div className="space-y-2" data-testid="locked-credentials-reset">
        <div>凭证库已锁定：{locked.join("、")}。{RESET_WARNING}</div>
        <ConfirmActionButton
          ariaLabel="重置本机凭证库"
          look={{ variant: "danger", size: "sm" }}
          confirmLabel="确认重置（旧凭证将备份，本机无法解密）"
          confirmLook={{ variant: "danger", size: "sm" }}
          onConfirm={reset}
        >
          重置本机凭证库
        </ConfirmActionButton>
      </div>
    </InlineBanner>
  );
}

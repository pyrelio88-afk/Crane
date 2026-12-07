import React, { useEffect, useId, useRef, useState } from "react";
import { KeyRound, LogIn } from "./Icons.tsx";
import { extractPairCodeFromLocation, redeemPairCode } from "../lib/api.ts";
import { FieldError, InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";

export function PairingGate({ onPaired }: { onPaired: () => void }) {
  const codeErrorId = useId();
  const codeInputRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState(() => extractPairCodeFromLocation());
  const [codeError, setCodeError] = useState("");
  const [deviceName, setDeviceName] = useState("Crane Workbench");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const autoCode = extractPairCodeFromLocation();
    if (!autoCode) return;
    let active = true;
    setBusy(true);
    setError(null);
    redeemPairCode(autoCode, "Crane Desktop")
      .then(() => {
        if (active) onPaired();
      })
      .catch((err: Error) => {
        if (active) {
          setError(err.message || "自动配对失败，请手动输入配对码");
          setBusy(false);
        }
      });
    return () => {
      active = false;
    };
  }, [onPaired]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!code.trim()) {
      setCodeError("请输入一次性配对码或粘贴 #pair=… 链接");
      codeInputRef.current?.focus();
      return;
    }
    setCodeError("");
    setBusy(true);
    setError(null);
    try {
      await redeemPairCode(code, deviceName.trim() || undefined);
      onPaired();
    } catch (err: any) {
      setError(err?.message || "配对失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-screen w-screen items-center justify-center bg-[var(--bg)] p-9">
      <div className="w-full max-w-md rounded-[var(--radius-lg)] border border-[var(--line-2)] bg-[var(--panel)] p-9">
        <div className="mb-7 flex items-center gap-4">
          <img src="/icon.png" alt="Crane" className="h-12 w-12 object-contain" />
          <div>
            <h1 className="text-[16px] font-semibold tracking-[-0.015em] text-[var(--fg)]">局域网 / 远程设备配对</h1>
          </div>
        </div>

        <form noValidate onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--fg-2)]">配对码</label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-2.5 text-[var(--fg-3)]" />
              <input
                ref={codeInputRef}
                type="text"
                autoFocus
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={codeError ? "true" : "false"}
                aria-describedby={codeError ? codeErrorId : undefined}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value);
                  if (codeError) setCodeError("");
                }}
                placeholder="例如: 8429-ABCD 或粘贴 #pair=..."
                className="crane-field h-9 pl-9 pr-3 font-mono text-sm"
              />
            </div>
            <FieldError id={codeErrorId} message={codeError} />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--fg-2)]">设备名称</label>
            <input
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              className="crane-field h-9 text-sm"
            />
          </div>

          <InlineBanner tone="error" message={error} onDismiss={() => setError(null)} />

          <Button
            type="submit"
            disabled={busy}
            variant="primary" className="h-10 w-full text-sm"
          >
            <LogIn />
            <span>{busy ? "正在安全配对…" : "验证并进入工作台"}</span>
          </Button>
        </form>
      </div>
    </div>
  );
}

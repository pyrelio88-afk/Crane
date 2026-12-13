import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { apiFetch } from "../lib/api.ts";
import { Check, Copy, KeyRound } from "./Icons.tsx";
import { InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";

interface Pairing { code: string; check: string; expires: number }
interface Connection { lan?: unknown; addresses?: unknown }

// These fields are one receipt. Never show a partial code or claim it hasn't already been redeemed.
function isReceipt(v: Partial<Pairing> | null): v is Pairing {
  return typeof v?.code === "string" && /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/.test(v.code)
    && typeof v.check === "string" && /^[A-F0-9]{4}-[A-F0-9]{4}$/.test(v.check)
    && Number.isSafeInteger(v.expires) && Number.isFinite(new Date(v.expires!).getTime());
}

export function DevicePairing({ connection }: { connection: Connection }) {
  const { lan, addresses } = connection;
  const endpoints = Array.isArray(addresses) ? addresses.filter(a => typeof a === "string" && a.trim()) : [];
  const trigger = useRef<HTMLButtonElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Pairing | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useLayoutEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  function hide(expired: boolean) {
    active.current?.abort();
    active.current = null;
    if (copyButton.current === document.activeElement) trigger.current?.focus();
    setReceipt(null);
    setCopied(false);
    setError("");
    setNotice(expired ? "配对码已到期" : "隐藏不会撤销配对码");
  }

  useEffect(() => {
    if (!receipt) return;
    const owner = active.current;
    let timer: ReturnType<typeof setTimeout>;
    const checkTime = () => {
      if (owner !== active.current || owner?.signal.aborted) return;
      clearTimeout(timer);
      const remaining = receipt.expires - Date.now();
      if (remaining <= 0) hide(true);
      else timer = setTimeout(checkTime, Math.min(remaining, 120_000));
    };
    checkTime();
    window.addEventListener("focus", checkTime);
    window.addEventListener("pageshow", checkTime);
    document.addEventListener("visibilitychange", checkTime);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", checkTime);
      window.removeEventListener("pageshow", checkTime);
      document.removeEventListener("visibilitychange", checkTime);
    };
  }, [receipt]);

  async function create() {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const data = await apiFetch<Partial<Pairing> | null>("/api/devices/pair",
        { method: "POST", body: "{}", signal: request.signal }, "once-200");
      if (request.signal.aborted) return;
      if (!isReceipt(data) || data.expires <= Date.now()) {
        active.current = null;
        setError(isReceipt(data) ? "配对码已到期，请重新生成" : "生成配对码失败，请重试");
      } else setReceipt(data);
    } catch {
      if (request.signal.aborted) return;
      active.current = null;
      setError("生成配对码失败，请重试");
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function copy() {
    const request = active.current;
    if (!request || !receipt) return;
    if (receipt.expires <= Date.now()) return hide(true);
    setError("");
    try {
      await navigator.clipboard.writeText(receipt.code);
      if (!request.signal.aborted) setCopied(true);
    } catch {
      if (!request.signal.aborted) setError("无法访问剪贴板，请手动复制配对码");
    }
  }

  return <>
    <div className="crane-section-card flex flex-wrap items-center justify-between gap-2.5">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <div className="font-semibold text-[var(--fg)]">
          {lan === true ? "电脑已开启局域网监听" : lan === false ? "仅本机环回" : "访问范围未知"}
        </div>
        <div className="font-mono text-[11px] text-[var(--fg-2)]">{endpoints.join(" · ") || "地址未知"}</div>
        {lan === true && <div className="mt-1 text-[var(--fg-2)]">局域网可访问性：尚未在手机验证</div>}
      </div>
      <Button variant="primary" size="sm" ref={trigger} loading={busy} onClick={receipt ? () => hide(false) : create}>
        <KeyRound /> {receipt ? "隐藏配对码" : "生成新设备配对码"}
      </Button>
    </div>
    <InlineBanner tone="error" message={error} dense />
    {notice && <div role="status">{notice}</div>}
    {receipt && <div className="crane-pop-in flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-4 py-3">
      <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
        <div className="font-mono text-sm font-semibold">一次性配对码：{receipt.code}</div>
        <div className="font-mono">核对码：{receipt.check}</div>
        <div role="status" className="text-[var(--fg-2)]">最晚到期：{new Date(receipt.expires).toLocaleTimeString()}</div>
      </div>
      <Button size="sm" ref={copyButton} onClick={copy}>
        {copied ? <Check className="text-[var(--ok)]" /> : <Copy />} {copied ? "已复制" : "复制配对码"}
      </Button>
    </div>}
  </>;
}

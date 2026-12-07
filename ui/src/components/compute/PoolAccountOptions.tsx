/*
 * iter-1203：执行设置、群聊成员算力等「账号」下拉统一按两类分组：API Key 与 登录账号（ChatGPT / 插件 OAuth 登录）。
 * 选项来自 /api/execution-options/:role（每项带 kind）。没有 kind 的旧数据按 API Key 处理。
 */
import React from "react";

export type PoolAccountOption = { providerId: string; providerLabel?: string; accountId: string; label: string; models: string[]; state: string; kind?: "api_key" | "login" };

const suffix = (state: string) => (state === "paused" ? " · 已暂停" : state === "cooldown" ? " · 冷却中" : "");

/** `<optgroup>`s for one channel's accounts: API Key first, then 登录账号 (empty groups are left out). */
export function PoolAccountOptions({ accounts }: { accounts: PoolAccountOption[] }) {
  const keys = accounts.filter((a) => a.kind !== "login");
  const logins = accounts.filter((a) => a.kind === "login");
  const item = (a: PoolAccountOption) => <option key={a.accountId} value={a.accountId} disabled={a.state === "paused"}>{a.label}{suffix(a.state)}</option>;
  return <>
    {keys.length > 0 && <optgroup label="API Key">{keys.map(item)}</optgroup>}
    {logins.length > 0 && <optgroup label="登录账号">{logins.map(item)}</optgroup>}
  </>;
}

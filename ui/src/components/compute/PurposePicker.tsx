/*
 * 统一号池 S3：新建 API 渠道 / CLI 账号时选用途（给 Code 用 / 给 Bot 用）。选定后锁定，界面不提供切换；
 * 换边只能删了重新添加（服务端改用途一律 409）。不受控的单选组，提交时从表单里读（formPurpose），不占父组件状态。
 */
import React from "react";

type PoolPurpose = "code" | "bot";

const PURPOSE_LOCK_HINT = "选定后不能修改；要换到另一边，请删除后重新添加。";

/** The purpose picked in the submitted form (defaults to Code when the picker is missing). */
export function formPurpose(e: React.FormEvent<HTMLFormElement>): PoolPurpose {
  return new FormData(e.currentTarget).get("purpose") === "bot" ? "bot" : "code";
}

export function PurposePicker({ className = "", label = "用途" }: { className?: string; label?: string }) {
  return (
    <fieldset className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--fg-2)] ${className}`}>
      <legend className="sr-only">{label}</legend>
      <span aria-hidden="true">{label}：</span>
      <label className="inline-flex items-center gap-1"><input type="radio" name="purpose" value="code" defaultChecked />给 Code 用</label>
      <label className="inline-flex items-center gap-1"><input type="radio" name="purpose" value="bot" />给 Bot 用</label>
      <span className="text-[11px]">{PURPOSE_LOCK_HINT}</span>
    </fieldset>
  );
}

/** A small lock tag shown on each channel / CLI account: which side it belongs to (never editable). */
export function PurposeTag({ purpose }: { purpose?: PoolPurpose }) {
  const bot = purpose === "bot";
  return (
    <span className="shrink-0 rounded-full bg-[var(--cr-fill)] px-2 py-0.5 text-[11px] text-[var(--fg-2)]" title={PURPOSE_LOCK_HINT} aria-label={bot ? "Bot 专用（已锁定）" : "Code 专用（已锁定）"}>
      🔒 {bot ? "Bot 专用" : "Code 专用"}
    </span>
  );
}

/*
 * 统一号池 S3：新建 API 渠道 / CLI 账号时选用途（给 Code 用 / 给 Bot 用）。选定后锁定，界面不提供切换；
 * 换边只能删了重新添加（服务端改用途一律 409）。用户规则：添加时必须自己二选一——两个都不默认选中，
 * 没选就不提交，并在选项旁提示（PURPOSE_REQUIRED）。受控：父组件持有所选值，提交成功后清空，下一次重新选。
 * 一键导入本机配置不经过这里，照规则归 Code。
 */
import React, { useId } from "react";
import { FieldError } from "../InlineFeedback.tsx";

export type PoolPurpose = "code" | "bot";

const PURPOSE_LOCK_HINT = "选定后不能修改；要换到另一边，请删除后重新添加。";
export const PURPOSE_REQUIRED = "请先选择用途：给 Code 用，还是给 Bot 用。";

export function PurposePicker({ value, onChange, error, className = "", label = "用途" }: {
  value: PoolPurpose | "";
  onChange: (purpose: PoolPurpose) => void;
  error?: string;
  className?: string;
  label?: string;
}) {
  const errId = useId();
  return (
    <fieldset
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--fg-2)] ${className}`}
      aria-describedby={error ? errId : undefined}
    >
      <legend className="sr-only">{label}</legend>
      <span aria-hidden="true">{label}：</span>
      {(["code", "bot"] as const).map((p) => (
        <label key={p} className="inline-flex items-center gap-1">
          <input type="radio" name="purpose" value={p} checked={value === p} aria-invalid={error ? "true" : undefined} onChange={() => onChange(p)} />
          {p === "code" ? "给 Code 用" : "给 Bot 用"}
        </label>
      ))}
      <span className="text-[11px]">{PURPOSE_LOCK_HINT}</span>
      <FieldError id={errId} message={error} className="basis-full" />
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

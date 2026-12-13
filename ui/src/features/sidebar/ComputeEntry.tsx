import React, { useRef, useState } from "react";
import { CraneBotAccounts, CraneCompute, CraneTerrace } from "../../components/Icons.tsx";
import { Menu, MenuItem } from "../../components/ui/Menu.tsx";
import { useAppStore } from "../../store/app-store.ts";

/**
 * iter-1203 (user, 2026-12-03): 算力舱 and Bot 库 are ONE entry, placed right under 群聊. Before, the Code pool and the
 * Bot pool sat in the bottom 「设置与算力舱」 menu while the Bot list's library actions (导入 / 已归档 Bot) were the Bot
 * section's last row (「Bot 库」). Now one row: its button opens the two pools (Code 算力舱 · Bot 账号与平台, each only
 * its own), and the Bot list portals its library actions into the same row's slot (data-slot="bot-actions").
 * 2026-12-03 (user): this entry is named 「云栖台」 (row, menu label) with a cloud-on-a-terrace mark; 云栖台 is the name of
 * this entry only — the app itself stays Crane (window title, <title>, wordmark unchanged).
 */
const COMPUTE_ENTRY_NAME = "云栖台";
export function ComputeEntry({ actionsRef }: { actionsRef: (node: HTMLElement | null) => void }) {
  const botPool = useAppStore((s) => s.botPoolSummary);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const openPool = (which: "quotaOpen" | "botPoolOpen") => { setOpen(false); useAppStore.getState().setModal(which, true); };
  return <div className="crane-sb-compute" data-testid="compute-library-row">
    <div className="relative min-w-0 flex-1">
      <button ref={trigger} type="button" className="crane-sb-compute-main" data-sb-nav tabIndex={-1} aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? "crane-sb-compute-menu" : undefined} onClick={() => setOpen((v) => !v)}>
        <CraneTerrace aria-hidden />
        <span className="crane-sb-title">{COMPUTE_ENTRY_NAME}</span>
        {botPool?.totalAccounts ? <span className="crane-sb-time tabular-nums" aria-label={`Bot 账号 ${botPool.signedIn}/${botPool.totalAccounts} 已登录`}>{botPool.signedIn}/{botPool.totalAccounts}</span> : null}
      </button>
      <Menu id="crane-sb-compute-menu" open={open} onClose={() => setOpen(false)} triggerRef={trigger} label={COMPUTE_ENTRY_NAME}
        className="crane-shell-menu crane-sb-compute-menu">
        <MenuItem className="crane-shell-menu-item" onClick={() => openPool("quotaOpen")}>
          <CraneCompute aria-hidden /><span className="flex-1">Code 算力舱</span>
        </MenuItem>
        <MenuItem className="crane-shell-menu-item" data-pool="bot" onClick={() => openPool("botPoolOpen")}>
          <CraneBotAccounts aria-hidden /><span className="flex-1">Bot 账号与平台</span>
        </MenuItem>
      </Menu>
    </div>
    <div ref={actionsRef} className="crane-sb-library-actions" data-slot="bot-actions" />
  </div>;
}

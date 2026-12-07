/*
 * iter-1203 群聊并入项目: the members of a project session, in its header — their faces and 「添加成员」.
 * A session with members is run by the rooms engine (relay, @, per-member compute are unchanged); removing a member and
 * its 本会话算力 stay in the right panel (成员), which 「管理成员」 opens.
 */
import { useEffect, useRef, useState } from "react";
import { CraneAddMember } from "../../components/Icons.tsx";
import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { Menu, MenuItem, MenuSeparator } from "../../components/ui/Menu.tsx";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import type { BotItem, RoomItem } from "../../lib/types/bot.ts";
import "./room-members.css";

const FACES = 4;

/** Who can join: Crane roles and Bots that run through Crane (native, or backed by a role); members already in are left out. */
export function memberCandidates(room: Pick<RoomItem, "members">, bots: readonly BotItem[], roles: ReadonlyArray<{ id: string; name: string }>) {
  const all = [...roles.map((r) => ({ id: r.id, name: r.name, bot: undefined as BotItem | undefined })),
    ...bots.filter((b) => b.kind !== "persona" && !b.archivedAt && (b.transport === "native" || b.roleId)).map((b) => ({ id: b.id, name: b.name, bot: b }))];
  return all.filter((item, index) => !room.members.includes(item.id) && all.findIndex((x) => x.id === item.id) === index);
}

export function RoomMembersBar({ room, bots, roleNames, busy, onChanged }: { room: RoomItem; bots: BotItem[]; roleNames: Record<string, string>;
  busy?: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [roles, setRoles] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void apiFetch<Array<{ id: string; name: string }>>("/api/roles").then((list) => { if (live && Array.isArray(list)) setRoles(list); }).catch(() => {});
    return () => { live = false; };
  }, [open]);
  const botOf = (id: string) => bots.find((b) => b.id === id || b.roleId === id);
  const nameOf = (id: string) => botOf(id)?.name ?? roleNames[id] ?? id;
  const add = async (id: string) => {
    setOpen(false);
    try {
      await apiFetch(`/api/rooms/${encodeURIComponent(room.id)}`, { method: "PATCH", body: JSON.stringify({ members: [...room.members, id] }) });
      onChanged();
      useAppStore.getState().pushToast({ tone: "success", message: `已添加 ${roles.find((r) => r.id === id)?.name ?? nameOf(id)}` });
    } catch (problem) {
      useAppStore.getState().pushToast({ tone: "error", message: problem instanceof Error ? `添加成员失败：${problem.message}` : "添加成员失败" });
    }
  };
  const candidates = memberCandidates(room, bots, roles);
  const shown = room.members.slice(0, FACES);
  return <div className="crane-room-members" role="group" aria-label={`成员 ${room.members.length} 位`} data-testid="room-members-bar">
    <span className="crane-room-faces">
      {shown.map((id) => {
        const bot = botOf(id);
        return <span key={id} className="crane-room-face" title={nameOf(id)}>
          <CraneBotAvatar seed={bot?.id ?? id} name={nameOf(id)} shape={bot?.avatarShape} color={bot?.avatarColor} avatar={bot?.avatar}
            avatarExpression={bot?.avatarExpression} avatarAccessory={bot?.avatarAccessory} avatarAccessories={bot?.avatarAccessories} size={22} still ring="var(--bg)" />
        </span>;
      })}
      {room.members.length > FACES && <span className="crane-room-face-more tabular-nums" aria-hidden>+{room.members.length - FACES}</span>}
    </span>
    <button ref={trigger} type="button" className="crane-ghost crane-btn-sm" aria-haspopup="menu" aria-expanded={open} disabled={busy}
      title={busy ? "成员正在发言，结束后再添加" : "添加成员（Bot 或 Code 角色）"} onClick={() => setOpen((v) => !v)}>
      <CraneAddMember aria-hidden />添加成员
    </button>
    <Menu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="添加成员" className="crane-shell-menu" placement={{ align: "end", gap: 4 }}>
      {candidates.map((item) => <MenuItem key={item.id} className="crane-shell-menu-item" onClick={() => void add(item.id)}>
        <CraneBotAvatar seed={item.bot?.id ?? item.id} name={item.name} shape={item.bot?.avatarShape} color={item.bot?.avatarColor} avatar={item.bot?.avatar} size={18} still />
        <span className="min-w-0 flex-1 truncate">{item.name}</span><span className="crane-bi-meta">{item.bot ? "Bot" : "Code 角色"}</span>
      </MenuItem>)}
      {!candidates.length && <MenuItem className="crane-shell-menu-item" disabled><span className="flex-1">没有可添加的成员</span></MenuItem>}
      <MenuSeparator className="crane-sb-menu-sep" />
      <MenuItem className="crane-shell-menu-item" onClick={() => { setOpen(false); useAppStore.getState().toggleWorkbench(true); }}>
        <span className="flex-1">管理成员与成员算力…</span>
      </MenuItem>
    </Menu>
  </div>;
}

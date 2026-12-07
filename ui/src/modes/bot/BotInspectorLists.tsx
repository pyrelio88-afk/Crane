// Bot 检查器的「设备」「角色」两个只读分区。从 BotWorkbench 拆出（iter-1203 行数棘轮）。
import React, { useEffect, useState } from "react";
import { Laptop } from "../../components/Icons.tsx";
import { apiFetch } from "../../lib/api.ts";
import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { EmptyLine, InspectorSection } from "./InspectorSection.tsx";
import type { BotItem } from "../../lib/types/bot.ts";

export function DevicesTab() {
  const [devices, setDevices] = useState<Array<{ id: string; name: string; current?: boolean; lastSeen?: number }> | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<typeof devices>("/api/devices").then((list) => { if (live) setDevices(Array.isArray(list) ? list : []); }).catch(() => { if (live) setDevices([]); });
    return () => { live = false; };
  }, []);
  return <div className="crane-bi-sections">
    <InspectorSection id="devices" title="已配对的 Crane 设备" count={devices?.length || undefined}>
      {devices === null ? <EmptyLine>读取中…</EmptyLine> : devices.length === 0 ? <EmptyLine>还没有配对的设备</EmptyLine> : <ul className="crane-bi-list">
        {devices.map((device) => <li key={device.id} className="crane-bi-task"><Laptop aria-hidden /><span className="min-w-0 flex-1 truncate">{device.name}</span>{device.current && <span className="crane-bi-chip" data-tone="ok">本机</span>}</li>)}
      </ul>}
      <p className="crane-bi-hint">这些是能访问这台 Crane 的设备，可在设置里撤销。</p>
    </InspectorSection>
  </div>;
}

export function AgentsTab({ bot }: { bot: BotItem }) {
  const [roles, setRoles] = useState<Array<{ id: string; name: string; description?: string }> | null>(null);
  useEffect(() => {
    let live = true;
    void apiFetch<typeof roles>("/api/roles").then((list) => { if (live) setRoles(Array.isArray(list) ? list : []); }).catch(() => { if (live) setRoles([]); });
    return () => { live = false; };
  }, []);
  const bound = bot.roleId ?? bot.personaRoleId;
  return <div className="crane-bi-sections">
    <InspectorSection id="agents" title="可协作的 Crane 角色" count={roles?.length || undefined}>
      {roles === null ? <EmptyLine>读取中…</EmptyLine> : roles.length === 0 ? <EmptyLine>还没有角色</EmptyLine> : <ul className="crane-bi-list">
        {roles.map((role) => <li key={role.id} className="crane-bi-task">
          <CraneBotAvatar seed={role.id} name={role.name} size={22} follow={false} still />
          <span className="min-w-0 flex-1 truncate">{role.name}</span>
          {bound === role.id && <span className="crane-bi-chip" data-tone="ok">已绑定</span>}
        </li>)}
      </ul>}
      <p className="crane-bi-hint">在群聊里 @ 这些角色即可把工作交给它们。</p>
    </InspectorSection>
  </div>;
}

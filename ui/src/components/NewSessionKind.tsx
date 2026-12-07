/*
 * iter-1203 群聊并入项目: 「新建会话」 starts with who the session is with — a Code role (this dialog), or one Bot / several
 * members (a session run by the rooms engine, created in the member dialog that NEW_ROOM_EVENT opens).
 */
import { NEW_ROOM_EVENT } from "../lib/nav-slots.ts";

export function NewSessionKind({ projectId, onSwitch }: { projectId?: string; onSwitch: () => void }) {
  return <div className="crane-seg" role="radiogroup" aria-label="会话成员">
    <button type="button" role="radio" aria-checked="true" className="crane-seg-item">Code 角色</button>
    <button type="button" role="radio" aria-checked="false" className="crane-seg-item" data-testid="new-session-members"
      onClick={() => { onSwitch(); window.dispatchEvent(new CustomEvent(NEW_ROOM_EVENT, { detail: { projectId: projectId || undefined } })); }}>Bot / 多成员</button>
  </div>;
}

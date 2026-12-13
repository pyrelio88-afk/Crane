import { PersonaAvatar } from "../../components/BrandIcons.tsx";
import { AtSign } from "../../components/Icons.tsx";
import { EmptyState } from "../../components/ui/EmptyState.tsx";
import { sameAvatarHue } from "../../lib/avatar-hue.ts";
import type { BotItem } from "../../lib/types/bot.ts";

export function RoomWelcome({ members, bots, titleId, memberName, onMention }: {
  members: string[];
  bots: BotItem[];
  titleId: string;
  memberName: (id: string) => string;
  onMention: (id: string | null) => void;
}) {
  const faces = members.slice(0, 4).map((id) => {
    const bot = bots.find((item) => item.id === id || item.roleId === id);
    const hue = { seed: bot?.id || id, color: bot?.avatarColor, shape: bot?.avatarShape, avatar: bot?.avatar };
    return { id, bot, hue };
  });
  return (
    <EmptyState className="crane-room-empty" titleId={titleId} title="讨论室已就绪"
      media={faces.length > 0 && <div className="crane-room-empty-stack">
        {faces.map(({ id, bot, hue }, index) => {
          // Ring and offset adjacent avatars of the same hue.
          const sameHue = index > 0 && sameAvatarHue(faces[index - 1].hue, hue);
          return (
            <span key={id} className="crane-room-empty-face" data-same-hue={sameHue ? "true" : undefined}>
              <PersonaAvatar id={hue.seed} name={memberName(id)} avatar={bot?.avatar} avatarShape={bot?.avatarShape}
                avatarColor={bot?.avatarColor} avatarExpression={bot?.avatarExpression}
                avatarAccessory={bot?.avatarAccessory} avatarAccessories={bot?.avatarAccessories}
                kind={bot?.kind} presetId={bot?.presetId} size={40} />
            </span>
          );
        })}
      </div>}
      actions={members.length > 0 && <>
        <button type="button" className="crane-primary" onClick={() => onMention(null)}>
          <AtSign /> 请全员发言
        </button>
        {members.slice(0, 3).map((id) => (
          <button key={id} type="button" className="crane-secondary" onClick={() => onMention(id)}>
            @{memberName(id)}
          </button>
        ))}
      </>}
    />
  );
}

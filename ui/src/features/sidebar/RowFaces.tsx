import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { VendorBrandIcon } from "../../components/BrandIcons.tsx";
import { MessageCircle } from "../../components/Icons.tsx";
import type { BotFace } from "./model.ts";

/**
 * The sidebar's heavy leads (R2a): plush avatar engine + brand icon resolver. SidebarRow loads this module on demand
 * (React.lazy) so the first-screen bundle stays at its pre-R2a size; the Bot/Code workspaces already ship these.
 */

/** One plush face, frozen asset passed through unchanged; still in lists (many rows, no idle loop per row). */
export function RowFace({ face, size }: { face: BotFace; size: number }) {
  return <CraneBotAvatar seed={face.id} name={face.name} avatar={face.avatar} shape={face.avatarShape} color={face.avatarColor}
    avatarExpression={face.avatarExpression} avatarAccessory={face.avatarAccessory} avatarAccessories={face.avatarAccessories}
    size={size} follow={false} still ring="var(--cr-side)" />;
}

/** A thread without a known brand is a conversation, not a compute provider. Keep Bot badges independent. */
export function RowBrand({ brand, size, thread }: { brand: string; size: number; thread?: boolean }) {
  return <VendorBrandIcon idOrName={brand} size={size} framed={false} fallback={thread ? <MessageCircle /> : undefined} />;
}

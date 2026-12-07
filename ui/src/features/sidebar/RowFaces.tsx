import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { VendorBrandIcon } from "../../components/BrandIcons.tsx";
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

/** The agent's official icon, unframed. */
export function RowBrand({ brand, size }: { brand: string; size: number }) {
  return <VendorBrandIcon idOrName={brand} size={size} framed={false} />;
}

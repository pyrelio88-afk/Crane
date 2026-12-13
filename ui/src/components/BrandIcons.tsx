import React, { useEffect, useState } from "react";
import { loadBrandSvg, resolveBrandSpec } from "../lib/brand-resolver.ts";
import { CraneBotAvatar } from "./CraneBotAvatar.tsx";
import { parseSealSpec } from "../lib/avatar-theme.ts";
import type { AvatarStyle } from "../lib/bot-appearance.ts";

import { Cpu } from "./Icons.tsx";

/**
 * Renders authentic SVG vendor, CLI, platform, Forge, or IM brand icons with theme-safe framing.
 */
export function VendorBrandIcon({
  idOrName,
  size = 18,
  framed = true,
  fallback,
  label,
  className = "",
}: {
  idOrName?: string | null;
  size?: number;
  framed?: boolean;
  fallback?: React.ReactElement;
  label?: string;
  className?: string;
}) {
  const spec = resolveBrandSpec(idOrName);
  const [svgResult, setSvgResult] = useState<{ url: string; svg: string }>();
  const [failedAsset, setFailedAsset] = useState("");
  const { svgUrl, mono } = spec;
  useEffect(() => {
    if (!svgUrl) return;
    let active = true;
    void loadBrandSvg(svgUrl, mono).then((svg) => {
      if (active) setSvgResult({ url: svgUrl, svg });
    }).catch(() => {});
    return () => { active = false; };
  }, [svgUrl, mono]);
  const svg = spec.svg ?? (svgResult?.url === svgUrl ? svgResult?.svg : undefined);
  const innerSize = framed ? Math.max(11, Math.round(size * 0.72)) : size;

  const inner = (
    <span
      style={{ width: innerSize, height: innerSize }}
      className={`inline-flex shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full ${
        spec.mono && !(fallback && spec.fallback) ? "text-[var(--fg)]" : ""
      }`}
      aria-hidden={label ? undefined : "true"}
      role={label ? "img" : undefined}
      aria-label={label || undefined}
    >
      {spec.asset && failedAsset !== spec.asset
        ? (
          <img
            src={spec.asset}
            alt=""
            decoding="async"
            className={`crane-brand-raster${framed ? "" : " crane-brand-raster--edge"} h-full w-full rounded-[var(--cr-r-1)] object-contain antialiased [image-rendering:-webkit-optimize-contrast]`}
            onError={() => setFailedAsset(spec.asset!)}
          />
        )
        : !spec.fallback && svg
          ? <span className="h-full w-full [&>svg]:h-full [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: svg }} />
          : fallback ?? <Cpu />}
    </span>
  );

  if (!framed) {
    return <span className={`inline-flex shrink-0 items-center justify-center ${className}`}>{inner}</span>;
  }

  return (
    <span
      style={{ width: size, height: size }}
      aria-hidden={label ? undefined : "true"}
      className={`inline-flex shrink-0 items-center justify-center ${className.includes("rounded-") ? "" : "rounded-[var(--cr-r-1)]"} border border-[var(--line)] bg-[var(--surface)] ${className}`}
    >
      {inner}
    </span>
  );
}

/**
 * Unified dynamic avatar component:
 * - Custom uploaded photo (`data:image/...`) -> crisp circular/rounded image
 * - Custom mineral seal (`crane-seal:...`) -> traditional Eastern seal stamp
 * - Default Bot face (`crane:<shape>:<color>`, legacy `hebao:` / `botark:`, or `avatarShape`) ->
 *   flat official-style mark (solid shape + white pill eyes).
 */
export function PersonaAvatar({
  id,
  name,
  avatar,
  avatarShape,
  avatarColor,
  avatarExpression,
  avatarAccessory,
  avatarAccessories,
  kind,
  presetId,
  size = 22,
  isWorking = false,
  isStreaming = false,
  followPointer = false,
  isPaused = false,
  pokeSignal = 0,
  interactive = true,
  greetOnMount = false,
  externalHover = false,
  externalPressed = false,
  showPlatformBadge = false,
  decorative = true,
  className = "",
}: AvatarStyle & {
  id?: string | null;
  name?: string | null;
  avatar?: string | null;
  avatarShape?: string | null;
  avatarColor?: string | null;
  kind?: "platform" | "persona" | "api" | string;
  presetId?: string | null;
  size?: number;
  variant?: "bust" | "circle";
  isWorking?: boolean;
  /** av4 (optional): reply is streaming — talk bob, happy hop when it ends. */
  isStreaming?: boolean;
  followPointer?: boolean;
  isPaused?: boolean;
  pokeSignal?: number;
  interactive?: boolean;
  greetOnMount?: boolean;
  externalHover?: boolean;
  externalPressed?: boolean;
  showShadow?: boolean;
  showPlatformBadge?: boolean;
  decorative?: boolean;
  className?: string;
}) {
  const [failedPhoto, setFailedPhoto] = useState<string>();
  if (avatar?.startsWith("data:image/") && avatar !== failedPhoto) {
    return (
      <span
        key={pokeSignal > 0 ? `img-poke-${pokeSignal}` : "img"}
        className={`relative inline-flex shrink-0 items-center justify-center ${pokeSignal > 0 ? "crane-avatar-pop" : ""} ${className}`}
      >
        <img
          src={avatar}
          onError={() => setFailedPhoto(avatar)}
          alt={decorative ? "" : name || id || "Avatar"}
          style={{ width: size, height: size }}
          className={`shrink-0 rounded-full border border-[var(--line)] object-cover transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)] ${
            externalPressed ? "scale-90" : externalHover ? "scale-105" : ""
          }`}
        />
        {showPlatformBadge && presetId && (
          <VendorBrandIcon
            idOrName={presetId}
            size={Math.max(12, Math.round(size * 0.44))}
            className="absolute -right-1 -bottom-1 rounded-full"
          />
        )}
      </span>
    );
  }

  const seal = parseSealSpec(avatar);
  if (seal) {
    const fontPx = Math.max(9, Math.round(size * (seal.text.length > 1 ? 0.42 : 0.52)));
    return (
      <span
        style={{
          width: size,
          height: size,
          borderColor: seal.color,
          color: seal.color,
          fontSize: fontPx,
        }}
        aria-hidden={decorative ? "true" : undefined}
        role={decorative ? undefined : "img"}
        aria-label={decorative ? undefined : name || id || seal.text}
        className={`inline-flex shrink-0 select-none items-center justify-center rounded-[var(--cr-r-1)] border-[1.5px] bg-[var(--surface)] font-serif font-semibold leading-none tracking-tighter ${className}`}
      >
        {seal.text}
      </span>
    );
  }

  const seed = String(id || name || presetId || "crane-bot");

  return (
    <span
      aria-hidden={decorative ? "true" : undefined}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : name || id || "Bot"}
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
    >
      <CraneBotAvatar
        seed={seed}
        name={name ?? undefined}
        shape={avatarShape}
        color={avatarColor}
        avatar={avatar === failedPhoto ? null : avatar}
        avatarExpression={avatarExpression}
        avatarAccessory={avatarAccessory}
        avatarAccessories={avatarAccessories}
        size={size}
        thinking={isWorking}
        streaming={isStreaming}
        still={isPaused}
        follow={followPointer ? "global" : interactive ? "near" : false}
        poke={pokeSignal}
        greetOnMount={greetOnMount}
      />
      {showPlatformBadge && (presetId || (kind && kind !== "persona")) && (
        <VendorBrandIcon
          idOrName={presetId}
          size={Math.max(12, Math.round(size * 0.46))}
          className="absolute -right-1 -bottom-1 rounded-full outline outline-1 outline-[var(--surface)]"
        />
      )}
    </span>
  );
}

/**
 * Compact circular quota health ring for TopBar & Composer runtime indicators.
 */
export function MiniQuotaRing({
  percent,
  size = 15,
}: {
  percent: number | null;
  size?: number;
}) {
  const r = (size - 3) / 2;
  const c = 2 * Math.PI * r;
  const clamped = percent === null ? 100 : Math.max(4, Math.min(100, percent));
  const offset = c * (1 - clamped / 100);
  const strokeColor =
    percent === null
      ? "var(--accent)"
      : percent >= 50
      ? "var(--ok)"
      : percent >= 20
      ? "var(--warn)"
      : "var(--err)";

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" focusable="false" className="shrink-0 -rotate-90">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth="2" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={strokeColor}
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={offset}
      />
    </svg>
  );
}

// Bot 形象弹窗的配色区：两行调色板 + 已存自定义色的独立色块（R1-12 从 BotAppearanceModal 拆出，DOM 不变）。
import React from "react";
import { Check } from "../../components/Icons.tsx";
import { BOT_COLORS, type BotColorId } from "../../lib/bot-appearance.ts";
import { eyeColorIsDark } from "./avatar-image.ts";

type PaletteEntry = (typeof BOT_COLORS)[number];

function PaletteRow({ row, entries, color, isDark, paletteActive, onSelectColor }: {
  row: "1" | "2";
  entries: readonly PaletteEntry[];
  color: BotColorId;
  isDark: boolean;
  paletteActive: boolean;
  onSelectColor: (id: BotColorId) => void;
}) {
  return (
    <div data-color-row={row} className="crane-avatar-color-row">
      {entries.map((c) => {
        const selected = paletteActive && color === c.id;
        const bgHex = isDark ? c.dark : c.light;
        return (
          <button
            key={c.id}
            type="button"
            title={c.label}
            aria-label={`选择颜色 ${c.label}`}
            aria-pressed={selected}
            onClick={() => onSelectColor(c.id)}
            style={{ backgroundColor: bgHex }}
            data-light={eyeColorIsDark(bgHex) ? "true" : undefined}
            className="crane-swatch"
          >
            {selected && <Check aria-hidden />}
          </button>
        );
      })}
    </div>
  );
}

export function AvatarColorPicker({ color, isDark, paletteActive, onSelectColor, customHex, customActive, onSelectCustom }: {
  color: BotColorId;
  isDark: boolean;
  /** A palette swatch can show as selected (no uploaded photo and no custom hex in use). */
  paletteActive: boolean;
  onSelectColor: (id: BotColorId) => void;
  customHex: string | null;
  customActive: boolean;
  onSelectCustom: () => void;
}) {
  const shared = { color, isDark, paletteActive, onSelectColor };
  return (
    <div aria-label="Bot 配色方案" className="flex w-full flex-col items-center gap-2.5 pt-1">
      <PaletteRow row="1" entries={BOT_COLORS.slice(0, 6)} {...shared} />
      <PaletteRow row="2" entries={BOT_COLORS.slice(6)} {...shared} />
      {/* R17.7 round 9: a stored custom hex is its own labelled chip after a divider (it used to sit in the
          palette right next to 橙 and read as "orange preset selected"). */}
      {customHex && (
        <div data-color-custom className="crane-swatch-custom-row">
          <button
            type="button"
            title={`自定义颜色 ${customHex}`}
            aria-label={`使用自定义颜色 ${customHex}`}
            aria-pressed={customActive}
            onClick={onSelectCustom}
            data-custom-swatch="true"
            className="crane-swatch-custom-chip"
            style={{ ["--custom-hex" as string]: customHex } as React.CSSProperties}
          >
            <span className="crane-swatch-custom-dot" aria-hidden>
              {customActive && <Check color={eyeColorIsDark(customHex) ? "var(--crane-swatch-check-on-light)" : "var(--crane-swatch-check-on-dark)"} />}
            </span>
            <span className="crane-swatch-custom-label">自定义</span>
            <span className="crane-swatch-custom-hex">{customHex.toUpperCase()}</span>
          </button>
        </div>
      )}
    </div>
  );
}

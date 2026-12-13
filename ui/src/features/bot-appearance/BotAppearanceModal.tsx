// Bot 形象编辑弹窗（R1-12 从 components/BotMotionAvatar.tsx 迁入 features/；渲染与交互不变）。
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { Check } from "../../components/Icons.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { CraneBotAvatar } from "../../components/CraneBotAvatar.tsx";
import { welcome } from "../../avatar/turnPose.ts";
import { setAppReduceMotion, useAppReduceMotion } from "../../avatar/motionPrefs.ts";
import { useAppStore } from "../../store/app-store.ts";
import {
  AVATAR_ACCESSORIES, AVATAR_EXPRESSIONS, AVATAR_SHAPE_LABELS, AVATAR_SHAPES, BOT_COLORS,
  encodeBotAvatarSpec, normalizeBotHex, parseBotAvatarSpec,
  toggleAvatarAccessory, resolveBotColor, resolveBotShape, type AvatarAccessory, type AvatarExpression,
  type BotColorId, type BotShapeId,
} from "../../lib/bot-appearance.ts";
import { cropAvatarFileToDataUrl } from "./avatar-image.ts";
import { AvatarColorPicker } from "./AvatarColorPicker.tsx";

/**
 * The ~40 still thumbnails (shapes, expressions, accessories) only depend on their own props, which stay the same for
 * most clicks (a shape click leaves the shape grid's colour and expression alone, a saving flag or a parent re-render
 * touches none of them). Memoised, so a click re-renders only the thumbnails whose look actually changed.
 */
const AvatarThumb = memo(CraneBotAvatar);

/** A stored colour that is a real custom hex (not a palette id or alias), normalised to #rrggbb. */
function storedCustomHex(color?: string | null): string | null {
  if (!color || BOT_COLORS.some((c) => c.id === color)) return null;
  return normalizeBotHex(color);
}


export function BotAppearanceModal({
  open,
  onClose,
  seed,
  botName,
  currentAvatar,
  currentShape,
  currentColor,
  currentExpression,
  currentAccessory,
  currentAccessories,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  seed: string;
  botName: string;
  currentAvatar?: string | null;
  currentShape?: string | null;
  currentColor?: string | null;
  currentExpression?: AvatarExpression;
  currentAccessory?: AvatarAccessory;
  currentAccessories?: AvatarAccessory[];
  onSave: (patch: {
    avatar?: string | null;
    avatarShape?: BotShapeId;
    avatarColor?: BotColorId;
    avatarExpression?: AvatarExpression | null;
    avatarAccessories?: AvatarAccessory[];
  }) => Promise<void> | void;
}) {
  const fileInputId = useId();
  const resolvedTheme = useAppStore((state) => state.resolvedTheme);
  const isDark = resolvedTheme === "dark";

  const parsedSpec = parseBotAvatarSpec(currentAvatar);
  const hasCustomImage = Boolean(currentAvatar && currentAvatar.startsWith("data:image/"));

  const [tab, setTab] = useState<"bot" | "upload">(hasCustomImage ? "upload" : "bot");
  const [shape, setShape] = useState<BotShapeId>(() =>
    resolveBotShape(seed, currentShape ?? parsedSpec?.shape),
  );
  const [color, setColor] = useState<BotColorId>(() =>
    resolveBotColor(seed, currentColor ?? parsedSpec?.color, currentShape ?? parsedSpec?.shape),
  );
  const [uploadedDataUrl, setUploadedDataUrl] = useState<string | null>(
    hasCustomImage ? currentAvatar! : null,
  );
  // A stored custom hex (presets/imports: "#f97316") is kept verbatim. It stays the
  // Bot's colour until the user explicitly picks a palette swatch; shape changes never
  // send a colour, so saving can't round it to the nearest palette entry (R17.7 r6 P1).
  const [customHex, setCustomHex] = useState<string | null>(() => storedCustomHex(currentColor));
  const [useCustom, setUseCustom] = useState<boolean>(() => Boolean(storedCustomHex(currentColor)));
  const [expression, setExpression] = useState<AvatarExpression>(currentExpression ?? "calm");
  const [accessories, setAccessories] = useState<AvatarAccessory[]>(() => currentAccessories ?? (currentAccessory ? [currentAccessory] : []));
  const reduceMotion = useAppReduceMotion();
  const [savingStyle, setSavingStyle] = useState(false);
  const [poke, setPoke] = useState(0);
  const preview = useMemo(() => welcome(poke), [poke]);
  const [error, setError] = useState<string | null>(null);

  const saveSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const lastSeedRef = useRef(seed);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const seedChanged = open && seed !== lastSeedRef.current;
    wasOpenRef.current = open;
    lastSeedRef.current = seed;
    if (!justOpened && !seedChanged) return;
    const spec = parseBotAvatarSpec(currentAvatar);
    const isImg = Boolean(currentAvatar && currentAvatar.startsWith("data:image/"));
    setTab(isImg ? "upload" : "bot");
    setShape(resolveBotShape(seed, currentShape ?? spec?.shape));
    setColor(resolveBotColor(seed, currentColor ?? spec?.color, currentShape ?? spec?.shape));
    setUploadedDataUrl(isImg ? currentAvatar! : null);
    const hex = storedCustomHex(currentColor);
    setCustomHex(hex);
    setUseCustom(Boolean(hex));
    setExpression(currentExpression ?? "calm");
    setAccessories(currentAccessories ?? (currentAccessory ? [currentAccessory] : []));
    setError(null);
  }, [open, seed, currentAvatar, currentShape, currentColor, currentExpression, currentAccessory, currentAccessories]);

  /** The colour actually painted: the kept custom hex, or the palette id. */
  const fillColor: string = useCustom && customHex ? customHex : color;
  /** Patch that applies a shape without touching the stored colour. */
  const shapePatch = (nextShape: BotShapeId) =>
    useCustom && customHex
      ? { avatar: null, avatarShape: nextShape }
      : { avatar: encodeBotAvatarSpec(nextShape, color), avatarShape: nextShape };

  const handleSelectShape = async (nextShape: BotShapeId) => {
    // Re-selecting the current shape is a no-op (just a playful poke), never a save.
    if (nextShape === shape && !uploadedDataUrl) {
      setPoke((n) => n + 1);
      return;
    }
    const prevShape = shape;
    const prevUploaded = uploadedDataUrl;
    const seq = ++saveSeqRef.current;
    setError(null);
    setShape(nextShape);
    setUploadedDataUrl(null);
    setPoke((n) => n + 1);
    try {
      await onSave(shapePatch(nextShape));
    } catch (err: any) {
      if (saveSeqRef.current === seq) {
        setShape(prevShape);
        setUploadedDataUrl(prevUploaded);
        setError(err?.message || "保存 Bot 造型失败");
      }
    }
  };

  const handleSelectCustom = async () => {
    if (!customHex || (useCustom && !uploadedDataUrl)) return;
    const prevUseCustom = useCustom;
    const prevUploaded = uploadedDataUrl;
    const seq = ++saveSeqRef.current;
    setError(null);
    setUseCustom(true);
    setUploadedDataUrl(null);
    try {
      await onSave({ avatar: null, avatarShape: shape, avatarColor: customHex as BotColorId });
    } catch (err: any) {
      if (saveSeqRef.current === seq) {
        setUseCustom(prevUseCustom);
        setUploadedDataUrl(prevUploaded);
        setError(err?.message || "保存 Bot 配色失败");
      }
    }
  };

  const handleSelectColor = async (nextColor: BotColorId) => {
    if (nextColor === color && !useCustom && !uploadedDataUrl) return;
    const prevColor = color;
    const prevUseCustom = useCustom;
    const prevUploaded = uploadedDataUrl;
    const seq = ++saveSeqRef.current;
    setError(null);
    setColor(nextColor);
    setUseCustom(false);
    setUploadedDataUrl(null);
    try {
      await onSave({
        avatar: encodeBotAvatarSpec(shape, nextColor),
        avatarShape: shape,
        avatarColor: nextColor,
      });
    } catch (err: any) {
      if (saveSeqRef.current === seq) {
        setColor(prevColor);
        setUseCustom(prevUseCustom);
        setUploadedDataUrl(prevUploaded);
        setError(err?.message || "保存 Bot 配色失败");
      }
    }
  };

  const handleSelectStyle = async (nextExpression: AvatarExpression, nextAccessories: AvatarAccessory[]) => {
    const accessoriesChanged = nextAccessories !== accessories;
    if (savingStyle || (nextExpression === expression && !accessoriesChanged)) return;
    setExpression(nextExpression);
    setAccessories(nextAccessories);
    setSavingStyle(true);
    setError(null);
    try {
      await onSave({
        ...(nextExpression !== expression ? { avatarExpression: nextExpression === "calm" ? null : nextExpression } : {}),
        ...(accessoriesChanged ? { avatarAccessories: nextAccessories } : {}),
      });
    } catch (problem) {
      setExpression(expression);
      setAccessories(accessories);
      setError(problem instanceof Error ? problem.message : "保存外观失败");
    } finally {
      setSavingStyle(false);
    }
  };

  function toggleAccessory(option: AvatarAccessory | null) {
    if (option === null) {
      if (accessories.length) void handleSelectStyle(expression, []);
      return;
    }
    const next = toggleAvatarAccessory(accessories, option);
    void handleSelectStyle(expression, next);
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Bot 形象"
      maxWidth="max-w-[640px]"
      trackOverlay
    >
      {/* Segmented Tabs: Bot | 上传图片 */}
      <div
        role="tablist"
        aria-label="形象类型切换"
        className="crane-segmented mb-4 flex w-full"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "bot"}
          onClick={() => setTab("bot")}
          className="crane-segmented-tab flex-1"
        >
          内置形象
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "upload"}
          onClick={() => setTab("upload")}
          className="crane-segmented-tab flex-1"
        >
          上传图片
        </button>
      </div>

      {error && <InlineBanner tone="error" message={error} onDismiss={() => setError(null)} dense className="mb-3" />}

      {tab === "bot" ? (
        <div className="crane-avatar-editor">
          <div className="crane-avatar-editor-preview">
            <button type="button" className="crane-avatar-preview" onClick={() => setPoke((value) => value + 1)}
              aria-label="预览并互动戳一戳 Bot 造型">
              <CraneBotAvatar seed={seed} shape={shape} color={fillColor} size={112} follow={false} gesture={preview}
                avatarExpression={expression} avatarAccessories={accessories} />
            </button>
            <AvatarColorPicker color={color} isDark={isDark} paletteActive={!uploadedDataUrl && !useCustom}
              onSelectColor={(id) => void handleSelectColor(id)} customHex={customHex}
              customActive={!uploadedDataUrl && useCustom} onSelectCustom={() => void handleSelectCustom()} />
            <label className="crane-avatar-motion-toggle" title="所有 Bot 头像静止（不呼吸、不眨眼、没有待机动作）">
              <input type="checkbox" checked={reduceMotion} onChange={(e) => setAppReduceMotion(e.target.checked)} />减少动态
            </label>
          </div>
          <div className="crane-avatar-editor-controls">
            <div className="crane-avatar-style-group">
              <span className="crane-avatar-field-label" aria-hidden>造型</span>
              <div role="group" aria-label="Bot 形状" className="crane-avatar-picker-grid">
                {AVATAR_SHAPES.map((option) => {
                  const label = AVATAR_SHAPE_LABELS[option];
                  const selected = !uploadedDataUrl && shape === option;
                  return <button key={option} type="button" title={label} data-shape-choice={option}
                    aria-label={`选择造型 ${label}`} aria-pressed={selected} disabled={savingStyle}
                    className="crane-avatar-option" onClick={() => void handleSelectShape(option)}>
                    <AvatarThumb seed={seed} shape={option} color={fillColor} size={30} avatarExpression={expression} still />
                    {selected && <Check aria-hidden className="crane-avatar-option-check" />}
                  </button>;
                })}
              </div>
            </div>
            <div className="crane-avatar-style-group">
              <span className="crane-avatar-field-label" aria-hidden>表情</span>
              <div role="group" aria-label="表情" className="crane-avatar-style-options crane-avatar-expressions">
                {Object.entries(AVATAR_EXPRESSIONS).map(([key, label]) => {
                  const option = key as AvatarExpression;
                  return <button key={option} type="button" aria-pressed={expression === option}
                    disabled={savingStyle || Boolean(uploadedDataUrl)} className="crane-avatar-option"
                    onClick={() => void handleSelectStyle(option, accessories)}>
                    <AvatarThumb seed={seed} shape={shape} color={fillColor} size={26} avatarExpression={option} still />
                    {label}
                    {expression === option && <Check aria-hidden className="crane-avatar-option-check" />}
                  </button>;
                })}
              </div>
            </div>
            <div className="crane-avatar-style-group">
              <span className="crane-avatar-field-label" aria-hidden>配饰</span>
              <div role="group" aria-label="配饰" className="crane-avatar-style-options crane-avatar-accessories">
                {[[null, "无配饰"] as const, ...Object.entries(AVATAR_ACCESSORIES)].map(([key, label]) => {
                  const option = key as AvatarAccessory | null;
                  const selected = option === null ? accessories.length === 0 : accessories.includes(option);
                  return <button key={option ?? "none"} type="button" aria-pressed={selected}
                    disabled={savingStyle || Boolean(uploadedDataUrl)} className="crane-avatar-option"
                    onClick={() => toggleAccessory(option)}>
                    <AvatarThumb seed={seed} shape={shape} color={fillColor} size={26} avatarExpression={expression}
                      avatarAccessory={option ?? undefined} still />
                    {label}
                    {selected && <Check aria-hidden className="crane-avatar-option-check" />}
                  </button>;
                })}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3.5 py-2">
          <div className="flex h-24 w-24 items-center justify-center overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--panel-muted)]">
            {uploadedDataUrl ? (
              <img src={uploadedDataUrl} alt={botName} className="h-full w-full object-cover" />
            ) : (
              <CraneBotAvatar seed={seed} shape={shape} color={fillColor} size={84} avatarExpression={expression} avatarAccessories={accessories} still />
            )}
          </div>

          <label
            htmlFor={fileInputId}
            className="crane-primary cursor-pointer"
          >
            选择本地图片（自动居中裁剪 160×160）
          </label>
          <input
            id={fileInputId}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              const prevUploaded = uploadedDataUrl;
              const seq = ++saveSeqRef.current;
              setError(null);
              try {
                const dataUrl = await cropAvatarFileToDataUrl(file);
                setUploadedDataUrl(dataUrl);
                await onSave({ avatar: dataUrl });
              } catch (err: any) {
                if (saveSeqRef.current === seq) {
                  setUploadedDataUrl(prevUploaded);
                  setError(err?.message || "读取或保存图片失败");
                }
              }
            }}
          />

          {uploadedDataUrl && (
            <button
              type="button"
              onClick={async () => {
                const prevUploaded = uploadedDataUrl;
                const seq = ++saveSeqRef.current;
                setError(null);
                setUploadedDataUrl(null);
                try {
                  await onSave(shapePatch(shape));
                  if (saveSeqRef.current === seq) setTab("bot");
                } catch (err: any) {
                  if (saveSeqRef.current === seq) {
                    setUploadedDataUrl(prevUploaded);
                    setError(err?.message || "恢复 Bot 造型失败");
                  }
                }
              }}
              className="crane-secondary crane-btn-sm"
            >
              恢复使用 Bot 造型
            </button>
          )}
        </div>
      )}
    </Dialog>
  );
}

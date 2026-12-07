# Crane Design System (`DESIGN.md`)

> Single source of truth for Crane's visual craft, perceptual `oklab` color mixing, typography & dark-mode optical compensation, 4px spatial grid, unified motion grammar, Voice Caret 8-state choreography, and Impeccable anti-AI-slop rules.

---

## 1. Dual Visual Worlds: Code vs. Bot

Crane separates its two workspaces at the structural and material level while sharing core mechanics (drag-resize gutters, focus outline, motion grammar, and accessibility fallbacks).

| Dimension | Code Mode (`[data-mode-stage="code"]`) | Bot Mode (`[data-mode-stage="bot"]`) |
| --- | --- | --- |
| **Metaphor** | Edge-to-edge neutral graphite panes split by 1px hairlines | Warm paper canvas (`#f4f1ec` / `#161412`) with floating rounded cards (`22px`) |
| **Density** | Dense 28px sidebar rows, monospace-friendly inspector & diff tabs | Faces first (pinned avatar tiles, identity header, segmented controls) |
| **Accent & Caret** | Monochrome ink `--accent` (`#0d0d0d` light / `#ffffff` dark) | Restrained crane vermilion `--crown` (`#d93a26` / `#ff7a63` / `#e0432b`) |
| **Selection Tint** | `--selection-bg` (`color-mix(in oklab, var(--accent) 16%/24%, transparent)`) | Vermilion-tinted `--selection-bg` (`color-mix(in oklab, var(--crown) 16%/24%, transparent)`) |
| **Brand Ink Rule** | Neutral monochrome chrome; status colors reserved for semantic states | Vermilion `--crown` appears only as a small mark: active notch, status dot, caret, or voice peak |

---

## 2. Color Tokens & Perceptual `oklab` Mixing

- **Ground & Ink Hierarchy** (`ui/src/styles/tokens.css`):
  - Light: `--bg-light: #eef0f3`, `--surface-light: #ffffff`, `--panel-light: #ffffff`, `--panel-muted-light: #f5f5f7`, `--fg-light: #0d0d0d`, `--fg-2-light: #5c5c66`, `--fg-3-light: #646470`.
  - Dark: `--bg-dark: #111215`, `--surface-dark: #191a1e`, `--panel-dark: #202126`, `--panel-muted-dark: #23252b`, `--fg-dark: #f5f5f7`, `--fg-2-dark: #b5b7c1`, `--fg-3-dark: #a4a7b2`.
  - Semantic status: `--ok` (`#15803d` / `#34d399`), `--warn` (`#b45309` / `#f59e0b`), `--err` (`#dc2626` / `#f87171`).
- **Browser Surfaces (`craft-floor`)**:
  - `--selection-bg-light` (`16%`) & `--selection-bg-dark` (`24%`) resolve to `--selection-bg`, applied on `::selection`.
  - `--caret-color` resolves to `var(--accent)` in Code mode and `var(--crown)` in Bot mode, applied to `input, textarea, [contenteditable="true"]`.
  - Bluma tactile top rim: `--raise-light: inset 0 1px 0 rgb(255 255 255 / 0.72)` / `--raise-dark: inset 0 1px 0 rgb(255 255 255 / 0.08)` resolved to `--raise` on composer wells and active segmented thumbs.
- **Perceptual `oklab` Policy**:
  - All translucent and tinted mixes in `ui/src/styles/` MUST use `color-mix(in oklab, ...)`.
  - `color-mix(in srgb, ...)` is forbidden (0 occurrences).
  - `color-mix(in oklch, ...)` MUST NOT be used on neutral greys (avoids Chromium issue 565837690 reddish neutral cast).
  - `tokens.css` MUST contain zero CSS `gradient()` calls (enforced by objective audit G4).

---

## 3. Typography, Optical Compensation & WCAG 1.4.12

- **Font Stacks**:
  - `--font-sans` / `--font-ui`: Optical Latin + CJK (`Inter`, `Segoe UI Variable Text`, `PingFang SC`, `HarmonyOS Sans SC`, `Microsoft YaHei UI`, `Noto Sans SC`).
  - `--font-display`: Display headings (`Segoe UI Variable Display`, `SF Pro Display`, `Inter`, `PingFang SC`).
  - `--font-mono`: `Cascadia Code`, `JetBrains Mono`, `SF Mono`, `ui-monospace`.
  - `--font-serif`: `Source Serif 4`, `Georgia`, `Songti SC`.
- **Unified Type Scale**:
  - `--text-2xs: 11px`, `--text-xs: 12px`, `--text-sm: 13px`, `--text-md: 14px`, `--text-lg: 16px`, `--text-xl: 20px`.
- **Dark-Mode Optical Compensation**:
  - `:root[data-theme="dark"] .prose-crane` and `:root[data-theme="dark"] .crane-bot-turn-bubble` apply `line-height: 1.72; letter-spacing: 0.006em;` to counter halation of light text on dark grounds.
- **Measure, Wrapping & Numerics**:
  - Reading measure: `.prose-crane > p, .prose-crane > ul, .prose-crane > ol, .prose-crane > blockquote` capped at `max-width: 72ch`.
  - Headings (`dialog h1`, `.crane-empty-title`, `.crane-native-ph-body h2`): `text-wrap: balance`.
  - Descriptions & hints (`.crane-bi-hint`, `.crane-bot-about-desc`): `text-wrap: pretty`.
  - Links (`:where(a)`, `.prose-crane a`): `text-underline-offset: 0.18em; text-decoration-thickness: from-font;`.
  - Tabular figures (`font-variant-numeric: tabular-nums`): `.crane-botpool-stat b`, `.crane-bl-time`, `.crane-ui-badge` (Badge primitive, count form), `.crane-code-tab-count`, `.crane-sr-count`, `.crane-bl-count`.
- **WCAG 1.4.12 Text Spacing Resilience**:
  - Pills and tabs (`.crane-botpool-status`, `.crane-bi-chip`, `.crane-ui-badge--status` (Badge primitive, status form), `.crane-dcard-chip`, `.crane-starter-chip`, `.crane-bot-tab`, `.crane-code-tab`) use `min-height` / `min-block-size` instead of clipping fixed `height` so expanded letter/word/line spacing never truncates labels.
- **Status & Empty-State Primitives** (ADR-0006, `ui/src/components/ui/`): session / Bot attention state (`idle` / `running` / `needsYou` / `doneUnread` / `error`, `lib/attention.ts`) is drawn only by `StatusDot` (`.crane-ui-status-dot[data-attention]`); counts and status pills only by `Badge` (`.crane-ui-badge`, `.crane-ui-badge--status`); empty blocks use `EmptyState` (`.crane-empty-state`: optional art via `media`, one `.crane-empty-title`, actions) and loading placeholders use `Skeleton` (the remaining hand-written empty / loading states are TASKS R7-02). Account-health and terminal-process dots are not migrated yet (TASKS R2-04a).

---

## 4. 4px Spatial Grid & Radius Scale

- **Spacing**: `--space-1: 4px`, `--space-2: 8px`, `--space-3: 12px`, `--space-4: 16px`, `--space-5: 20px`, `--space-6: 24px`, `--space-8: 32px`.
- **Radii**: `--radius-sm: 6px`, `--radius-md: 8px`, `--radius-lg: 12px`, `--radius-xl: 16px`; shells/cards scale up to `20px`–`24px` (`dialog`, `.crane-main`, `.crane-composer-card`), pills/avatars use `999px`.

---

## 5. Motion Grammar & Accessibility Fallbacks

- **Unified Durations**: `--dur-press: 90ms`, `--dur-instant: 120ms`, `--dur-fast: 150ms`, `--dur-quick: 180ms`, `--dur-standard: 220ms`, `--dur-sheet: 280ms`, `--dur-emphasis: 560ms`.
- **Springs**: Generator-locked (`ui/scripts/spring-linear.mjs`) `--spring-snappy` (k=600, c=44), `--spring-soft` (k=500, c=36), `--spring-bouncy` (k=260, c=20, avatar poke only), with `cubic-bezier` fallbacks.
- **Exit-Faster Rule**: Native `<dialog>` enters at `--dur-sheet` (280ms) and exits via `dialog[data-closing]` + `dialog[data-closing]::backdrop` at `--dur-fast` (150ms).
- **Hover-Stable Hit Targets**: Outer clickable `<button>` elements (`.crane-bot-hero-btn`, `.crane-starter-chip`) never shift on hover; only inner wrappers (`.crane-bot-hero-inner`, `.crane-starter-chip > span`) translate under `@media (prefers-reduced-motion: no-preference)`.
- **Pointer-Aware Action Toolbars**: `.crane-msg-copy-btn` fades in on parent `:hover` / `:focus-within` on hover-capable devices and stays visible under `@media (hover: none)`.
- **Accessibility**:
  - `@media (prefers-reduced-motion: reduce)`: retains opacity and semantic state color changes while disabling spatial transforms and looping animations.
  - `@media (forced-colors: active)`: maps surfaces and interactive rings to `Canvas`, `CanvasText`, `ButtonText`, and `Highlight`.

---

## 6. Voice Caret 8-State Choreography

| State | Visual & Behavioral Contract |
| --- | --- |
| `idle` | Resting circular mic button (`.crane-voice-btn`), neutral ink, no caret bar shown |
| `waking` | Subtle `--accent` border/tint + breathing ring (`no-preference`), awaits mic stream/recognizer start |
| `listening` | Restrained `--crown` vermilion state, inline `.crane-voice-caret` with 5 `.crane-voice-bar` meters driven by `--voice-level` (`0..1`) + white core, live `.crane-voice-interim`, and `.crane-voice-cancel` (`Esc`) |
| `thinking` | Neutral held state while finalizing transcript after `stop()` |
| `settling` | Brief commit transition; `.crane-voice-spark` plays once only when `prefers-reduced-motion: no-preference` |
| `mic-blocked` | `--err` state + polite `role="status"` `.crane-voice-status[data-tone="error"]` permission guidance |
| `mic-lost` | `--err` state + `.crane-voice-status[data-tone="error"]` hardware/network recovery hint |
| `nothing-heard` | `--warn` state + `.crane-voice-status[data-tone="warn"]` timeout guidance (`unsupported` also uses polite status) |

---

## 7. Impeccable Anti-AI-Slop Rules

1. **No decorative gradients**: zero `gradient()` in `tokens.css`; never use neon/purple/cyan SaaS gradients.
2. **No glass-on-glass**: translucent materials (`--material-thin` / `regular` / `thick`) belong on floating controls/toolbars only; content transcripts, inspectors, and dialogs stay solid.
3. **No jittering hit targets**: never translate or scale an outer interactive target on hover.
4. **No clipped text**: never apply rigid pixel `height` to pill badges or tabs that contain localized copy.
5. **No uncalibrated color mixes**: zero `in srgb` mixes; zero `in oklch` mixes on neutral greys.
6. **No unverified springs**: spring `linear()` curves must match `ui/scripts/spring-linear.mjs` output exactly.

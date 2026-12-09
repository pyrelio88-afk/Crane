// deep-test-3：Bot 形象弹窗里约 40 个静止缩略图共 2046 个 SVG 节点，每次点击全部重渲染（打开一次约 0.7 s）。
// 修复：缩略图 memo；毛绒位图在用时不再输出只给矢量兜底用的 clipPath / 遮蔽渐变，没画的配饰不输出它们的渐变。
// 这里锁住「不输出」和「需要时仍输出」两头，以及弹窗的节点上限。
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CraneBotAvatar } from "../components/CraneBotAvatar.tsx";
import { BotAppearanceModal } from "../features/bot-appearance/BotAppearanceModal.tsx";

const ids = (root: Element) => [...root.querySelectorAll("defs [id]")].map((n) => n.id.replace(/^.*?-(?=[a-z-]+$)/, ""));

describe("avatar defs only carry what is painted", () => {
  it("a still plush avatar without accessories emits no fallback clip / occlusion and no accessory paints", () => {
    const { container } = render(<CraneBotAvatar seed="s" shape="star" color="blue" size={26} still />);
    expect(ids(container).sort()).toEqual(["shadow", "tone"]);
    expect(container.querySelector("[data-avatar-silhouette]")).not.toBeNull();
  });

  it("the vector fallback brings the body clip and occlusion back when the bitmap fails", () => {
    const { container } = render(<CraneBotAvatar seed="s" shape="star" color="blue" size={26} still />);
    fireEvent.error(container.querySelector('image[data-avatar-bitmap="body"]')!);
    expect(ids(container)).toEqual(expect.arrayContaining(["body", "occl"]));
    const occlusion = container.querySelector("[data-avatar-occlusion]")!;
    const uid = occlusion.getAttribute("clip-path")!.match(/url\(#(.*)-body\)/)![1];
    expect(container.querySelector(`[id="${uid}-body"]`)).not.toBeNull();
    expect(container.querySelector(`[id="${uid}-occl"]`)).not.toBeNull();
  });

  it("every accessory paint that is referenced is defined", () => {
    for (const [color, accessories] of [["blue", ["crest", "feather", "cap"]], ["black", ["crest"]], ["blue", ["bow"]], ["blue", ["crest"]]] as const) {
      const { container, unmount } = render(<CraneBotAvatar seed="s" shape="blob" color={color} size={96} avatarAccessories={[...accessories]} still />);
      const refs = [...container.querySelectorAll("[fill]")].map((n) => /^url\(#(.+)\)$/.exec(n.getAttribute("fill")!)?.[1]).filter((id): id is string => Boolean(id));
      expect(refs.length, `${color} ${accessories}`).toBeGreaterThan(0);
      for (const id of refs) expect(container.querySelector(`[id="${id}"]`), `${color} ${accessories}: #${id}`).not.toBeNull();
      unmount();
    }
  });
});

describe("Bot appearance dialog stays light", () => {
  it("opens with well under the old 2046 SVG nodes", () => {
    render(<BotAppearanceModal open onClose={() => {}} seed="draft-x" botName="x" onSave={vi.fn()} />);
    expect(screen.getByLabelText("选择造型 星星")).toBeInTheDocument();
    expect(document.querySelectorAll("svg *").length).toBeLessThan(1500);
  });
});

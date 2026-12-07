// R1-12：形状表、fnv1a 与旧头像前缀解析迁入 lib/bot-appearance.ts 后只有一个解析器。
// 旧数据（crane: / hebao: / botark: 三种前缀）必须仍可读；CraneBotAvatar 依赖的 fnv1a 与形状解析结果不变。
import { describe, expect, it } from "vitest";
import {
  AVATAR_SHAPES, BOT_FACE_SHAPES, fnv1a, parseBotAvatarSpec, resolveBotColor, resolveBotShape,
} from "../lib/bot-appearance.ts";

describe("R1-12 · one avatar-spec parser for crane:/hebao:/botark:", () => {
  it.each([
    ["crane:star:red", { shape: "star", color: "red" }],
    ["hebao:programmer:cyan", { shape: "capsule", color: "cyan" }],
    ["botark:teardrop:pink", { shape: "drop", color: "magenta" }],
  ])("parseBotAvatarSpec reads legacy prefix %s", (avatar, expected) => {
    expect(parseBotAvatarSpec(avatar)).toEqual(expected);
  });

  it.each(["crane", "hebao", "botark"])("resolveBotShape falls back to the %s: avatar hint when no shape is stored", (prefix) => {
    expect(resolveBotShape("seed", null, { avatar: `${prefix}:heart:blue` })).toBe("heart");
    expect(resolveBotShape("seed", undefined, { avatar: `  ${prefix}:pill:blue  ` })).toBe("capsule");
  });

  it("only the three prefixes are specs: photos, seals, other prefixes and padded values are not parsed", () => {
    expect(parseBotAvatarSpec("hebao:sail:violet")).toEqual({ shape: "sail", color: "violet" });
    // An unknown shape id in a spec falls through to the seed hash, exactly as before the merge.
    expect(resolveBotShape("seed", null, { avatar: "botark:x" })).toBe(resolveBotShape("seed"));
    for (const value of [undefined, null, "", "data:image/png;base64,AAAA", "crane-seal:abc", "grok:blob:red", " crane:blob:red"]) {
      expect(parseBotAvatarSpec(value)).toBeNull();
    }
    // The shape hint (not the stored-spec parse) trims, as resolveBotFaceShape always did.
    expect(resolveBotShape("seed", null, { avatar: " crane:heart:red" })).toBe("heart");
  });

  it("keeps fnv1a and the 13-shape table byte-identical to the pre-move values (CraneBotAvatar idle delay + seed shapes)", () => {
    expect(["", "crane", "alive-bot", "测试 Grok", "b1"].map(fnv1a)).toEqual([2166136261, 462731910, 2447421234, 4024027200, 2351703228]);
    expect(BOT_FACE_SHAPES).toEqual(["blob", "pebble", "square", "sparkle", "clover", "heart", "flower", "drop", "capsule", "triangle", "house", "star", "hexagon"]);
    // iter-1203 (user): 「鹤」 is inserted first in the picker; the original order after it is unchanged.
    expect(AVATAR_SHAPES[0]).toBe("crane");
    expect(AVATAR_SHAPES.slice(1, 6)).toEqual(["tide-pod", "sprout", "rounded-diamond", "sail", "mitten"]);
    expect(resolveBotShape("alive-bot")).toBe(BOT_FACE_SHAPES[fnv1a("alive-bot:shape") % 13]);
    expect(resolveBotColor("alive-bot")).toBe(["orange", "yellow", "green", "cyan", "blue", "violet", "magenta", "red"][fnv1a("alive-bot:color") % 8]);
  });
});

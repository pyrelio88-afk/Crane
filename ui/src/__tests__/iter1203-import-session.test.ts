/**
 * 云栖台 iteration (2026-12-03) — user image 4. Pasting a session into a Bot account on desktop also writes its cookies
 * into the account's own partition (crane-desktop:bot-account-import-session). That write used to be swallowed
 * (`.catch(() => undefined)` and a `{ ok: false }` answer ignored), so the import looked done while the native page stayed
 * signed out. Now a failed write rejects with a SessionImportError naming the reason; the UI shows it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionImportError, pasteCredential } from "../lib/bot-pool.ts";

const account = { id: "bacc_1", platformId: "grok", displayName: "Grok", status: "signed-in", source: "paste" };

afterEach(() => { vi.unstubAllGlobals(); delete (window as any).CraneDesktop; });

describe("iter-1203 pasteCredential reports a failed session write", () => {
  it("rejects with the desktop's reason when the cookies could not be written", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(account)));
    (window as any).CraneDesktop = { botAccountImportSession: vi.fn(async () => ({ ok: false, reason: "没有属于这个平台的 Cookie 可导入" })) };
    const error = await pasteCredential("bacc_1", "cookie", "sid=1").catch((e) => e);
    expect(error).toBeInstanceOf(SessionImportError);
    expect(error.message).toContain("没有属于这个平台的 Cookie 可导入");
    expect(error.message).toContain("Bot 原生页仍会是未登录");
    expect(error.account).toMatchObject({ id: "bacc_1" });
  });

  it("rejects when the bridge throws", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(account)));
    (window as any).CraneDesktop = { botAccountImportSession: vi.fn(async () => { throw new Error("IPC 断开"); }) };
    await expect(pasteCredential("bacc_1", "json", "[]")).rejects.toThrow(/IPC 断开/);
  });

  it("resolves when the write succeeded, and a token (no cookies) never calls the bridge", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(account)));
    const bridge = vi.fn(async () => ({ ok: true, imported: 2 }));
    (window as any).CraneDesktop = { botAccountImportSession: bridge };
    await expect(pasteCredential("bacc_1", "cookie", "sid=1; b=2")).resolves.toMatchObject({ id: "bacc_1" });
    await expect(pasteCredential("bacc_1", "token", "tok")).resolves.toMatchObject({ id: "bacc_1" });
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it("the web build (no desktop bridge) just saves the credential", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(account)));
    await expect(pasteCredential("bacc_1", "cookie", "sid=1")).resolves.toMatchObject({ id: "bacc_1" });
  });
});

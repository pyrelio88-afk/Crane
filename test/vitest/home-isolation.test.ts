// was: 「不读写真实 CRANE_USER_HOME」— ui/vitest.config.ts points both homes at a throwaway directory for test:ui.
import { describe, expect, it } from "vitest";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

describe("test:ui home isolation", () => {
  it("CRANE_USER_HOME and CRANE_HOME are a throwaway directory, not the real home", () => {
    const user = process.env.CRANE_USER_HOME ?? "";
    expect(user.startsWith(tmpdir())).toBe(true);
    expect(user).not.toBe(homedir());
    expect(process.env.CRANE_HOME).toBe(join(user, ".crane"));
  });
});

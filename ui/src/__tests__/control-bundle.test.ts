// @vitest-environment node
import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";
import { reiconOutlineOnly } from "../../reicon-outline-only.ts";
import * as icons from "../components/Icons.tsx";
import * as paths from "../components/control-paths.ts";

const moduleId = resolve("src/components/Icons.tsx");
const entry = resolve("control-probe.ts");
const names = Object.keys(icons) as (keyof typeof icons)[];

// Build each real consumer separately. A multi-entry Rollup build can put
// unrelated geometry in a common chunk even if every export is tree-shakeable.
async function bundle(keys: (keyof typeof icons)[]) {
  const result = await build({
    configFile: false,
    logLevel: "error",
    plugins: [reiconOutlineOnly(), {
      name: "control-consumer",
      resolveId: (id) => id === entry ? id : null,
      load: (id) => id === entry ? `export { ${keys.join(", ")} } from ${JSON.stringify(moduleId)};` : null,
    }],
    esbuild: { jsx: "automatic" },
    build: {
      write: false,
      minify: false,
      target: "esnext",
      lib: { entry, formats: ["es"], fileName: "control" },
      rollupOptions: { external: ["react", "react/jsx-runtime"] },
    },
  });
  if (!Array.isArray(result)) throw new Error("No ES output");
  const chunks = result.flatMap((r) => r.output).filter((c) => c.type === "chunk");
  expect(chunks).toHaveLength(1);
  // Inspect actual emitted modules too: an import that keeps a registry of
  // unused paths alive must fail even if it calls just one icon factory.
  const expected = Object.keys(paths).filter((p) => keys.some((k) => icons[k] === icons[p as keyof typeof paths]));
  const artwork = Object.entries(chunks[0].modules).find(([id]) => id.endsWith("/control-paths.ts"));
  expect([...(artwork?.[1].renderedExports ?? [])].sort()).toEqual(expected.sort());
  const code = chunks[0].code;
  expect(code).not.toMatch(/\bF:\s*[`'"]/);
  return [...code.matchAll(/\b(?:ink|createIcon)\(\s*["'](\w+)["']/g)].map((match) => match[1]).sort();
}

it("accounts for all 142 drawings and 11 aliases, and detects a second retained drawing", async () => {
  expect(names).toHaveLength(153);
  expect(new Set(names.map((name) => icons[name].displayName)).size).toBe(142);
  expect(await bundle(["Search", "Pin"])).toEqual(["Pin", "Search"]);
  expect(await bundle(["Ellipsis", "MoreHorizontal"])).toEqual(["MoreH"]);
});

it.each(names)("isolates %s in its own consumer, without a second glyph or a filled variant", async (name) => {
  expect(await bundle([name])).toEqual([icons[name].displayName]);
});

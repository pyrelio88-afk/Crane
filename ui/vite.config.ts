import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { reiconOutlineOnly } from "./reicon-outline-only.ts";

export default defineConfig({
  plugins: [react(), tailwindcss(), reiconOutlineOnly()],
  server: {
    fs: { allow: [".", "../assets/brand-icons", "../src"].map((path) => fileURLToPath(new URL(path, import.meta.url))) },
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:7788",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
    // 「鹤」 idle-motion layers (ui/src/avatar/craneLayers.ts) stay separate files, fetched only when a crane moves;
    // inlining them as base64 grew the CraneBotAvatar chunk 135 kB → 199 kB. Everything else keeps Vite's default.
    assetsInlineLimit: (filePath: string) => (/[\\/]crane-layer-[^\\/]+\.webp$/.test(filePath) ? false : undefined),
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules")) {
            if (id.includes("react-markdown") || id.includes("remark") || id.includes("unified") || id.includes("micromark") || id.includes("mdast")) {
              return "vendor-markdown";
            }
            if (id.includes("reicon-react")) {
              return "vendor-icons";
            }
            if (id.includes("react") || id.includes("zustand") || id.includes("scheduler")) {
              return "vendor-react";
            }
          }
          return undefined;
        },
      },
    },
  },
});

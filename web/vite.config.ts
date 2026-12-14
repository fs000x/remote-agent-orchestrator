import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

// The build must satisfy DESIGN-V2 §10.2's CSP (`default-src 'self'`):
// no inline scripts, no modulepreload polyfill (Vite injects it by default),
// no inline styles. scripts/check-web.mjs verifies index.html after the build.
export default defineConfig({
  root: here,
  base: "/",
  plugins: [preact()],
  build: {
    outDir: resolve(here, "..", "dist", "web"),
    emptyOutDir: true,
    target: "es2020",
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  test: {
    environment: "jsdom",
    include: ["web/src/**/*.test.tsx", "web/src/**/*.test.ts"],
  },
} as never);

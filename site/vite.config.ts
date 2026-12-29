import { join } from "node:path";

// Run by the Vite of `web/`. Relative addresses work below any path.
export default {
  root: import.meta.dirname,
  base: "./",
  resolve: { alias: { "node:crypto": join(import.meta.dirname, "crypto.ts") } },
  build: { outDir: "dist", emptyOutDir: true, target: "es2023" },
};

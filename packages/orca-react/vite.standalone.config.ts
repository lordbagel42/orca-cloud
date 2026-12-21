import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, transformWithEsbuild } from "vite";
import react from "@vitejs/plugin-react";

// Standalone build: one ES module with React and every dependency inlined, plus the stylesheet, in
// dist/standalone/. For pages without a bundler, such as Django templates.
const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    {
      // Vite keeps whitespace in ES library builds; this file is served as is, so minify it fully.
      name: "orca-standalone-minify",
      apply: "build",
      renderChunk: (code, chunk) => transformWithEsbuild(code, chunk.fileName, { minify: true, sourcemap: true, legalComments: "none" }),
    },
    {
      name: "orca-standalone-stylesheet",
      apply: "build",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "orca-slicer.css", source: fs.readFileSync(src("styles.css"), "utf8") });
      },
    },
  ],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    target: "es2022",
    outDir: "dist/standalone",
    emptyOutDir: true,
    sourcemap: true,
    lib: { entry: src("standalone.tsx"), formats: ["es"], fileName: () => "orca-slicer.js" },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});

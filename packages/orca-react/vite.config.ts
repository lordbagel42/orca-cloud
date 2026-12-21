import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Library build: ESM entries in dist/ (declarations come from tsc -p tsconfig.build.json) and one
// stylesheet, dist/styles.css. React, three and the other dependencies stay external, so the host
// app's bundler resolves a single copy of each.
const src = (file: string) => fileURLToPath(new URL(`./src/${file}`, import.meta.url));
const entries: Record<string, string> = { index: src("index.ts"), session: src("session.ts") };
// The server-side forwarder ships as "@lordbagel42/orca-react/forward" when it is present.
if (fs.existsSync(src("forward.ts"))) entries.forward = src("forward.ts");

const external = ["react", "react-dom", "three", "lucide-react", "fflate"];

function stylesheet(): Plugin {
  return {
    name: "orca-react-stylesheet",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "styles.css", source: fs.readFileSync(src("styles.css"), "utf8") });
    },
  };
}

export default defineConfig({
  plugins: [react(), stylesheet()],
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    lib: { entry: entries, formats: ["es"] },
    rollupOptions: {
      external: (id) => external.some((dep) => id === dep || id.startsWith(`${dep}/`)),
    },
  },
});

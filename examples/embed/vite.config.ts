import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Builds the page against the published build of @lordbagel42/orca-react (dist), as an outside app would.
export default defineConfig({
  plugins: [react()],
  build: { target: "es2022" },
});

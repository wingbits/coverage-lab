import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { appVersion } from "./src/version.ts";

export default defineConfig({
  root: "web",
  plugins: [react()],
  // Shown in Settings, so anyone can say which version they run.
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    // During development, API calls go to the running collector.
    proxy: { "/api": `http://localhost:${process.env.PORT ?? 8505}` },
  },
});

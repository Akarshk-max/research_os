import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/* The renderer is app/renderer. The Electron main process is plain CommonJS
   under app/main and is never bundled — it runs as Node. */
export default defineConfig({
  root: "app/renderer",
  plugins: [react()],
  base: "./",                  // file:// loading in the packaged app
  server: { port: 5273, strictPort: true },
  build: { outDir: "../../dist", emptyOutDir: true }
});

// The dev server's port is the one tauri.conf.json's devUrl names, so the two cannot disagree. Tauri loads the window from it in
// `npm run tauri dev`.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tauriConf from "./src-tauri/tauri.conf.json" with { type: "json" };

const DEV_PORT = Number(new URL(tauriConf.build.devUrl).port);

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: DEV_PORT, strictPort: true },
  build: { target: "es2022" },
});

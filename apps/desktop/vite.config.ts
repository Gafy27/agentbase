// The dev server's port is the one tauri.conf.json's devUrl names, so the two cannot disagree. Tauri loads the window from it in
// `npm run tauri dev`.
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tauriConf from "./src-tauri/tauri.conf.json" with { type: "json" };

const DEV_PORT = Number(new URL(tauriConf.build.devUrl).port);

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // The app imports the ADE records from apps/ade (the one list the terminal CLI and the app share), and the API's shapes from the repo's
  // src/contract (the one contract every host reads), so the dev server may serve the repo root.
  server: {
    port: DEV_PORT,
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL("../../", import.meta.url)), fileURLToPath(new URL("../", import.meta.url)), fileURLToPath(new URL(".", import.meta.url))] },
  },
  build: { target: "es2022" },
});

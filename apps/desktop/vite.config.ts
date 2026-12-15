// The dev server's port is the one tauri.conf.json's devUrl names. Tauri loads the window from it in `npm run tauri dev`.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const DEV_PORT = 1420;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: DEV_PORT, strictPort: true },
  build: { target: "es2022" },
});

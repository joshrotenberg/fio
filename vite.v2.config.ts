import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// fio 2: the regia front end prototype. A separate Vite app beside fio 1 so the two can run
// side by side while v2 is built. It talks to regia through src/v2/api/client.ts only; with
// VITE_REGIA_URL unset it answers from sample data.
export default defineConfig({
  root: fileURLToPath(new URL("./src/v2", import.meta.url)),
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  envDir: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  server: { port: 5175 },
  build: { outDir: fileURLToPath(new URL("./dist-v2", import.meta.url)), emptyOutDir: true },
});

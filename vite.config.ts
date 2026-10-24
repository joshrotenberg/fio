import { existsSync, readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

function devProxy() {
  const url = process.env.FIO_DEV_URL;
  if (!url) return `http://localhost:${process.env.API_PORT ?? 8788}`;
  const token =
    process.env.FIO_TOKEN ??
    (existsSync("fio.token") ? readFileSync("fio.token", "utf8").trim() : "");
  return {
    target: url,
    changeOrigin: true,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  };
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.ico", "favicon.svg", "apple-touch-icon.png", "brand/*.svg"],
      manifest: {
        name: "fio",
        short_name: "fio",
        description: "A personal development agent",
        display: "standalone",
        start_url: "/",
        background_color: "#f7f7f5",
        theme_color: "#083855",
        icons: [
          { src: "favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        navigateFallback: "/index.html",
        // Sign-in links (?k=) must reach the server so it can set the cookie.
        navigateFallbackDenylist: [/^\/api\//, /[?&]k=/],
      },
    }),
  ],
  server: {
    port: 5174,
    // FIO_DEV_URL points the dev client at a deployed capo (the token comes from fio.token),
    // so the UI can be worked on against live data.
    proxy: { "/api": devProxy() },
  },
});

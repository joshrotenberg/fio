import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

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
    proxy: { "/api": `http://localhost:${process.env.API_PORT ?? 8788}` },
  },
});

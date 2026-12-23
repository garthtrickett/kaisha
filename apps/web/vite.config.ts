import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = process.env.KAISHA_SERVER ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  // Customers get their own page, without any of the team's app in it.
  build: { rollupOptions: { input: ["index.html", "support/index.html"] } },
  server: {
    port: 5173,
    proxy: {
      "/api": server,
      "/mcp": server,
      "/ws": { target: server.replace(/^http/, "ws"), ws: true },
    },
  },
});

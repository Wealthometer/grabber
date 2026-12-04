import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // During development, API calls go to the local server.
    proxy: { "/api": "http://localhost:3000" },
  },
});

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The app lives in web/; VITE_CONVEX_URL comes from the project's .env.local.
export default defineConfig({
  plugins: [react()],
  envDir: "..",
  server: { port: 5183 },
});

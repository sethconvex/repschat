import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The app lives in web/; VITE_CONVEX_URL comes from the project's .env.local.
export default defineConfig({
  plugins: [react()],
  envDir: "..",
  server: { port: 5183 },
  // onnxruntime-web finds its .wasm next to its own module; Vite's dependency prebundling moves
  // the module and loses it (web/src/pose/rtmpose.ts).
  optimizeDeps: { exclude: ["onnxruntime-web"] },
});

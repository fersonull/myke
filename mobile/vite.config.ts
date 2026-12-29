import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import pkg from "./package.json";

export default defineConfig({
  plugins: [preact()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    target: "es2022",
    outDir: "dist",
  },
});

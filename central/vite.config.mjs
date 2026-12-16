import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
export default defineConfig({
  publicDir: false,
  root: fileURLToPath(new URL(".", import.meta.url)),
  // assetsInlineLimit 0: a CSP da central só aceita arquivos do próprio
  // servidor, então fonte ou imagem embutida como data: seria bloqueada.
  build: { outDir: "public", emptyOutDir: true, assetsInlineLimit: 0 },
  server: { proxy: { "/api": "http://localhost:3000" } },
});

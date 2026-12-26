import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import {
  build,
  defaultClientConditions,
  defineConfig,
  type Plugin,
} from "vite";

function serviceWorker(): Plugin {
  return {
    name: "resolay:service-worker",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const files = Object.values(bundle);
      const urls = files.map(({ fileName }) => `/${fileName}`);
      urls.push("/appearance.js");
      const version = createHash("sha256");
      version.update(
        readFileSync(new URL("public/appearance.js", import.meta.url)),
      );
      for (const file of files) {
        version.update(file.fileName);
        version.update(file.type === "chunk" ? file.code : file.source);
      }
      const name = `resolay-precache-${version.digest("hex").slice(0, 16)}`;
      const built = await build({
        configFile: false,
        logLevel: "warn",
        publicDir: false,
        define: { __PRECACHE__: JSON.stringify({ name, urls }) },
        build: {
          write: false,
          lib: {
            entry: fileURLToPath(new URL("src/sw.ts", import.meta.url)),
            formats: ["iife"],
            name: "serviceWorker",
          },
        },
      });
      const [output] = [built].flat();
      if (output === undefined || !("output" in output)) {
        throw new Error("The service worker build produced no output");
      }
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: output.output[0].code,
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), serviceWorker()],
  resolve: { conditions: ["@resolay/source", ...defaultClientConditions] },
  server: { proxy: { "/api": "http://localhost:3000" } },
});

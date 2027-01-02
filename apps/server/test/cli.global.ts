import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite-plus";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    resolayCli: string;
  }
}

const cliPackage = fileURLToPath(
  new URL("../../../packages/cli/", import.meta.url),
);

export default async function bundleCli(project: TestProject) {
  const bundled = mkdtempSync(join(tmpdir(), "resolay-cli-"));
  const outDir = join(bundled, "dist");
  const bundle = async () => {
    copyFileSync(
      join(cliPackage, "package.json"),
      join(bundled, "package.json"),
    );
    await build({
      root: cliPackage,
      configFile: false,
      logLevel: "error",
      ssr: {
        noExternal: true,
        resolve: { conditions: ["@resolay/source", "node", "import"] },
      },
      build: { ssr: "src/main.ts", outDir },
    });
  };
  await bundle();
  project.onTestsRerun(() =>
    bundle().catch((error) => {
      rmSync(outDir, { recursive: true, force: true });
      console.error("The CLI was not bundled", error);
    }),
  );
  project.provide("resolayCli", join(outDir, "main.js"));
  return () => rmSync(bundled, { recursive: true });
}

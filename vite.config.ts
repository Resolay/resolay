import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      checks: { command: [], dependsOn: ["lint", "typecheck"] },
    },
  },
});

import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "@playwright/test";

function isHeldElsewhere(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST";
}

export async function holdingSignInPolicy(
  run: () => Promise<void>,
): Promise<void> {
  const info = test.info();
  const { outputDir } = info.project;
  await mkdir(outputDir, { recursive: true });
  const held = join(outputDir, ".sign-in-policy.lock");
  for (;;) {
    const attempted = Date.now();
    try {
      await mkdir(held);
      break;
    } catch (error) {
      if (!isHeldElsewhere(error)) throw error;
      await sleep(100);
      info.setTimeout(info.timeout + (Date.now() - attempted));
    }
  }
  try {
    await run();
  } finally {
    await rmdir(held);
  }
}

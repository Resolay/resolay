import { inject, onTestFinished } from "vitest";
import { type Own, temporaryDirectory } from "./owned.ts";

export const ownInTest: Own = (_, release) =>
  onTestFinished(async () => {
    await release();
  });

export function testDirectory(prefix: string): string {
  return temporaryDirectory(ownInTest, inject("runDirectory"), prefix);
}

import { expect } from "vitest";

export function expectProportionalWork(
  work: (text: string) => unknown,
  textOf: (size: number) => string,
  size: number,
): void {
  const fastest = (text: string) =>
    Math.min(
      ...Array.from({ length: 5 }, () => {
        const start = performance.now();
        work(text);
        return performance.now() - start;
      }),
    );
  const short = fastest(textOf(size));
  expect(fastest(textOf(16 * size)) / short).toBeLessThan(64);
}

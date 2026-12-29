import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

const samples = new Map<string, number[]>();
for await (const line of createInterface({ input: process.stdin })) {
  const clean = stripVTControlCharacters(line.replaceAll("^[[", "\x1b["));
  const browser = clean.match(
    /\[(?:workspace|first run)\] › e2e\/(.+?\.spec\.ts):.* \(([\d.]+)(ms|s)\)$/,
  );
  const server = clean.match(
    /✓\s+@resolay\/server\s+test\/(\S+\.test\.ts)\s+\(.*\)\s+(\d+)ms$/,
  );
  const [, file, time, unit] = browser ?? server ?? [];
  if (!file) continue;
  const key = `${browser ? "browser" : "vitest"} ${file}`;
  const times = samples.get(key) ?? [];
  times.push(Number(time) / (unit === "s" ? 1 : 1000));
  samples.set(key, times);
}

for (const [key, times] of samples) {
  const seconds = times.reduce((sum, time) => sum + time, 0) / times.length;
  console.log(`${key}\t${seconds.toFixed(2)} s\t${times.length} samples`);
}

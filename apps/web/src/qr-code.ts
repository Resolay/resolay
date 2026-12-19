import encodeQR from "qr";

export type QrCode = { size: number; path: string };

export const quietZoneModules = 4;

type DarkRun = { x: number; length: number };

function darkRunsOf(row: readonly boolean[]): DarkRun[] {
  const runs: DarkRun[] = [];
  row.forEach((dark, x) => {
    if (!dark) return;
    const last = runs.at(-1);
    if (last !== undefined && last.x + last.length === x) last.length += 1;
    else runs.push({ x, length: 1 });
  });
  return runs;
}

export function qrCodeOf(text: string): QrCode {
  const modules = encodeQR(text, "raw", { border: quietZoneModules });
  return {
    size: modules.length,
    path: modules
      .flatMap((row, y) =>
        darkRunsOf(row).map(
          ({ x, length }) => `M${x} ${y}h${length}v1h-${length}z`,
        ),
      )
      .join(""),
  };
}

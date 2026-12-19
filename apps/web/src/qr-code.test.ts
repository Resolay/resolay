import { decodeQR } from "qr/decode.js";
import { describe, expect, test } from "vitest";
import { type QrCode, qrCodeOf, quietZoneModules } from "./qr-code.ts";

const otpauthUri =
  "otpauth://totp/Resolay:ada%40example.test?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Resolay";

type Module = { x: number; y: number };

function darkModulesOf({ path }: QrCode): Module[] {
  const run = /M(\d+) (\d+)h(\d+)v1h-\3z/y;
  const modules: Module[] = [];
  while (run.lastIndex < path.length) {
    const drawn = run.exec(path);
    if (drawn === null) throw new Error(`Unexpected path at ${run.lastIndex}`);
    const [, x, y, length] = drawn.map(Number);
    for (let offset = 0; offset < Number(length); offset++) {
      modules.push({ x: Number(x) + offset, y: Number(y) });
    }
  }
  return modules;
}

function rasterized(code: QrCode, pixelsPerModule = 4) {
  const width = code.size * pixelsPerModule;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (const { x, y } of darkModulesOf(code)) {
    for (let row = 0; row < pixelsPerModule; row++) {
      const start =
        ((y * pixelsPerModule + row) * width + x * pixelsPerModule) * 4;
      for (let column = 0; column < pixelsPerModule; column++) {
        data.set([0, 0, 0], start + column * 4);
      }
    }
  }
  return { width, height: width, data };
}

describe("qrCodeOf", () => {
  test("a scanner reading the drawn dark modules gets back the otpauth URI", () => {
    expect(decodeQR(rasterized(qrCodeOf(otpauthUri)))).toBe(otpauthUri);
  });

  test("the code keeps a quiet zone of four light modules on every side", () => {
    const code = qrCodeOf(otpauthUri);
    const modules = darkModulesOf(code);
    const inner = code.size - quietZoneModules;
    expect(modules.length).toBeGreaterThan(0);
    expect(
      modules.every(
        ({ x, y }) =>
          x >= quietZoneModules &&
          y >= quietZoneModules &&
          x < inner &&
          y < inner,
      ),
    ).toBe(true);
    expect(Math.min(...modules.map(({ x }) => x))).toBe(quietZoneModules);
    expect(Math.max(...modules.map(({ y }) => y))).toBe(inner - 1);
  });
});

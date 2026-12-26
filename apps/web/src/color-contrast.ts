type Tokens = Map<string, string>;

function declarations(block: string): Tokens {
  return new Map(
    [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(
      ([, name = "", value = ""]) => [name, value.trim()] as const,
    ),
  );
}

export function themes(source: string): { light: Tokens; dark: Tokens } {
  const light = /^:root \{([^{}]*)\}/m.exec(source)?.[1];
  const dark = /^:root \{\s*@variant dark \{([^{}]*)\}/m.exec(source)?.[1];
  if (light === undefined || dark === undefined) {
    throw new Error("styles.css needs a light and a dark :root block");
  }
  const tokens = declarations(light);
  return { light: tokens, dark: new Map([...tokens, ...declarations(dark)]) };
}

type Rgb = [number, number, number];

function fromHex(hex: string): Rgb {
  const channels = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (channels === null) throw new Error(`Not a hex color: ${hex}`);
  return [channels[1], channels[2], channels[3]].map((channel) => {
    const value = Number.parseInt(channel ?? "", 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
}

function fromOklch(value: string): Rgb {
  const parts = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (parts === null) throw new Error(`Not an oklch color: ${value}`);
  const [lightness, chroma, hue] = parts.slice(1).map(Number) as Rgb;
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((channel) => Math.min(1, Math.max(0, channel))) as Rgb;
}

function resolve(tokens: Tokens, name: string): Rgb {
  const value = tokens.get(name);
  if (value === undefined) throw new Error(`styles.css has no ${name}`);
  const reference = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
  if (reference !== undefined) return resolve(tokens, reference);
  return value.startsWith("#") ? fromHex(value) : fromOklch(value);
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(
  tokens: Tokens,
  foreground: string,
  background: string,
) {
  const [high, low] = [
    luminance(resolve(tokens, foreground)),
    luminance(resolve(tokens, background)),
  ].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

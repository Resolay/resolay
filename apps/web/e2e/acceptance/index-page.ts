import { fileURLToPath } from "node:url";
import { capturesFolder } from "../../scripts/capture-folder.ts";
import {
  type Area,
  type AreaId,
  appliesTo,
  type Screen,
  type Variant,
} from "./screens.ts";

export const capturesDir = capturesFolder(
  fileURLToPath(new URL("../..", import.meta.url)),
  process.env.RESOLAY_CAPTURES_DIR,
);

type IndexInput = {
  areas: Record<AreaId, Area>;
  screens: readonly Screen[];
  variants: readonly Variant[];
  captured: ReadonlySet<string>;
  commit: string;
  date: string;
};

export function capturePath(screen: Screen, variant: Variant): string {
  return `${screen.id}/${variant.id}.png`;
}

const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escaped(text: string): string {
  return text.replace(/[&<>"']/g, (character) => escapes[character] ?? "");
}

const style = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; font-size: 14px; }
body { margin: 0 auto; padding: 24px; max-width: 1600px; }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 32px 0 4px; }
header p, .check { margin: 0; color: GrayText; }
table { border-collapse: collapse; width: 100%; margin-top: 12px; table-layout: fixed; }
th, td { border: 1px solid color-mix(in srgb, currentColor 20%, transparent); padding: 8px; vertical-align: top; text-align: left; }
thead th { font-weight: 600; font-size: 12px; }
th[scope="row"] { width: 220px; font-weight: 400; }
th[scope="row"] strong { display: block; margin-bottom: 4px; }
ul { margin: 4px 0 0; padding-left: 16px; color: GrayText; font-size: 12px; }
img { display: block; width: 100%; height: auto; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); }
.absent { color: GrayText; font-style: italic; }
.missing { color: #b42318; font-weight: 600; }
`;

function cell(screen: Screen, variant: Variant, input: IndexInput): string {
  if (!appliesTo(screen, variant)) {
    return `<td class="absent">Not applicable at ${variant.viewport.width}px wide</td>`;
  }
  const path = capturePath(screen, variant);
  if (!input.captured.has(path)) {
    return `<td class="missing">Missing</td>`;
  }
  const alt = escaped(`${screen.title}, ${variant.label}`);
  return `<td><a href="${escaped(path)}"><img src="${escaped(path)}" alt="${alt}" loading="lazy"></a></td>`;
}

function row(screen: Screen, input: IndexInput): string {
  const checks = screen.areas
    .map((id) => {
      const area = input.areas[id];
      return `<li>${escaped(area.name)}: ${escaped(area.visualCheck)}</li>`;
    })
    .join("");
  const cells = input.variants
    .map((variant) => cell(screen, variant, input))
    .join("");
  return `<tr><th scope="row"><strong>${escaped(screen.title)}</strong><code>${escaped(screen.id)}</code><ul>${checks}</ul></th>${cells}</tr>`;
}

function section(id: AreaId, input: IndexInput): string {
  const shown = input.screens.filter((screen) => screen.areas[0] === id);
  if (shown.length === 0) return "";
  const area = input.areas[id];
  const headings = input.variants
    .map((variant) => `<th scope="col">${escaped(variant.label)}</th>`)
    .join("");
  return `<section><h2>${escaped(area.name)}</h2><p class="check">Visual check: ${escaped(area.visualCheck)}</p><table><thead><tr><th scope="col">Screen</th>${headings}</tr></thead><tbody>${shown.map((screen) => row(screen, input)).join("")}</tbody></table></section>`;
}

export function indexPage(input: IndexInput): string {
  const sections = (Object.keys(input.areas) as AreaId[])
    .map((id) => section(id, input))
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Resolay web acceptance captures</title>
<style>${style}</style>
</head>
<body>
<header>
<h1>Resolay web acceptance captures</h1>
<p>Commit <code>${escaped(input.commit)}</code>, captured ${escaped(input.date)}</p>
</header>
<main>
${sections}
</main>
</body>
</html>
`;
}

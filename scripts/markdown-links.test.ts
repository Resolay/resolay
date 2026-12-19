import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import siteConfig from "../docs/.vitepress/config.ts";

const repository = fileURLToPath(new URL("..", import.meta.url));

const documentationFiles = execFileSync(
  "git",
  [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "*.md",
    ":!apps",
    ":!packages",
  ],
  { cwd: repository, encoding: "utf8" },
)
  .split("\0")
  .filter((path) => path !== "" && existsSync(join(repository, path)));

function withoutCodeFences(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gm, "");
}

function headingAnchors(markdown: string): Set<string> {
  return new Set(
    [...withoutCodeFences(markdown).matchAll(/^#+\s+(.+)$/gm)].map(
      ([, heading = ""]) =>
        heading
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, "")
          .replaceAll(" ", "-"),
    ),
  );
}

function relativeLinks(markdown: string): string[] {
  return [...withoutCodeFences(markdown).matchAll(/\]\(([^)\s]+)\)/g)]
    .map(([, target = ""]) => target)
    .filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target));
}

function brokenLinks(file: string): string[] {
  const markdown = readFileSync(join(repository, file), "utf8");
  return relativeLinks(markdown).filter((link) => {
    const [path = "", fragment] = link.split("#");
    const target =
      path === ""
        ? join(repository, file)
        : resolve(repository, dirname(file), path);
    if (!existsSync(target)) return true;
    if (fragment === undefined || statSync(target).isDirectory()) return false;
    return !headingAnchors(readFileSync(target, "utf8")).has(fragment);
  });
}

test("every relative link in the documentation reaches a file and a heading", () => {
  expect(documentationFiles).toContain("docs/index.md");
  expect(
    Object.fromEntries(
      documentationFiles
        .map((file) => [file, brokenLinks(file)] as const)
        .filter(([, broken]) => broken.length > 0),
    ),
  ).toEqual({});
});

function pageOfSiteLink(link: string): string {
  const path = link.split("#")[0] ?? "";
  return join("docs", path.endsWith("/") ? `${path}index.md` : `${path}.md`);
}

function siteLinks(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: { link?: string; items?: unknown }) => [
    ...(entry.link === undefined ? [] : [entry.link]),
    ...siteLinks(entry.items),
  ]);
}

test("every nav and sidebar link of the site reaches a page", () => {
  const { nav, sidebar } = siteConfig.themeConfig ?? {};
  const links = [...siteLinks(nav), ...siteLinks(sidebar)].filter((link) =>
    link.startsWith("/"),
  );
  expect(links.length).toBeGreaterThan(0);
  expect(
    links.filter((link) => !documentationFiles.includes(pageOfSiteLink(link))),
  ).toEqual([]);
});

test("the documentation index links every page under docs", () => {
  const index = readFileSync(join(repository, "docs/index.md"), "utf8");
  const linked = new Set(
    relativeLinks(index).map((link) => join("docs", link.split("#")[0] ?? "")),
  );
  expect(
    documentationFiles.filter(
      (file) =>
        file.startsWith("docs/") &&
        file !== "docs/index.md" &&
        !linked.has(file),
    ),
  ).toEqual([]);
});

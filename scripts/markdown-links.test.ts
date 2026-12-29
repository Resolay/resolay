import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import siteConfig from "../docs/.vitepress/config.ts";

const repository = fileURLToPath(new URL("..", import.meta.url));
const publicDocumentationOrigin = "https://docs.resolay.com";

const publicDocumentationFiles = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: repository, encoding: "utf8" },
)
  .split("\0")
  .filter(
    (file) =>
      file !== "" &&
      file !== "pnpm-lock.yaml" &&
      existsSync(join(repository, file)) &&
      readFileSync(join(repository, file), "utf8").includes(
        "https://docs.resolay.com",
      ),
  );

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

test("every page under docs is linked from the index or site navigation", () => {
  const index = readFileSync(join(repository, "docs/index.md"), "utf8");
  const { nav, sidebar } = siteConfig.themeConfig ?? {};
  const navigation = [...siteLinks(nav), ...siteLinks(sidebar)]
    .filter((link) => link.startsWith("/"))
    .map(pageOfSiteLink);
  const linked = new Set([
    ...relativeLinks(index).map((link) =>
      join("docs", link.split("#")[0] ?? ""),
    ),
    ...navigation,
  ]);
  expect(
    documentationFiles.filter(
      (file) =>
        file.startsWith("docs/") &&
        file !== "docs/index.md" &&
        !linked.has(file),
    ),
  ).toEqual([]);
});

function canonicalPublicDocumentationLink(link: string): boolean {
  let url: URL;
  let path: string;
  try {
    url = new URL(link);
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  if (
    url.origin !== "https://docs.resolay.com" ||
    path.includes("//") ||
    path.split("/").at(-1) === "index" ||
    /\.(?:md|html)/i.test(path)
  ) {
    return false;
  }
  const page =
    path === "/"
      ? "docs/index.md"
      : path.endsWith("/")
        ? join("docs", `${path.slice(1)}index.md`)
        : join("docs", `${path.slice(1)}.md`);
  if (page === "docs/index.md" && path !== "/") return false;
  if (!existsSync(join(repository, page))) return false;
  if (url.hash === "") return true;
  try {
    return headingAnchors(readFileSync(join(repository, page), "utf8")).has(
      decodeURIComponent(url.hash.slice(1)),
    );
  } catch {
    return false;
  }
}

function extractPublicDocumentationLinks(content: string): string[] {
  return (
    content.match(
      /https:\/\/docs\.resolay\.com(?:\/[^\s?#)"'<>`\\$]*)?(?:\?[^\s#)"'<>`\\$]*)?(?:#[^\s)"'<>`\\$]*)?/g,
    ) ?? []
  );
}

test.each([
  { link: publicDocumentationOrigin, accepted: true },
  { link: `${publicDocumentationOrigin}/index`, accepted: false },
  { link: `${publicDocumentationOrigin}/sso/index`, accepted: false },
  { link: `${publicDocumentationOrigin}#x`, accepted: false },
  {
    link: `${publicDocumentationOrigin}?from=readme#missing`,
    accepted: false,
  },
  { link: `${publicDocumentationOrigin}/sso//`, accepted: false },
  { link: `${publicDocumentationOrigin}/sso`, accepted: false },
  {
    link: `${publicDocumentationOrigin}/install/docker-compose.html`,
    accepted: false,
  },
  {
    link: `${publicDocumentationOrigin}/install/docker-compose/`,
    accepted: false,
  },
  {
    link: `${publicDocumentationOrigin}/install/docker-compose#unknown-heading`,
    accepted: false,
  },
  { link: `${publicDocumentationOrigin}/sso/`, accepted: true },
  {
    link: `${publicDocumentationOrigin}/install/docker-compose`,
    accepted: true,
  },
  {
    link: `${publicDocumentationOrigin}/install/docker-compose#start-the-stack`,
    accepted: true,
  },
])(
  "public documentation link $link is accepted: $accepted",
  ({ link, accepted }) => {
    expect(extractPublicDocumentationLinks(link)).toEqual([link]);
    expect(canonicalPublicDocumentationLink(link)).toBe(accepted);
  },
);

test("public documentation links reach a canonical page and its heading", () => {
  const broken = publicDocumentationFiles.flatMap((file) => {
    const content = readFileSync(join(repository, file), "utf8");
    const links = extractPublicDocumentationLinks(content);
    return links
      .filter((link) => {
        return !canonicalPublicDocumentationLink(link.replace(/[.,;]$/, ""));
      })
      .map((link) => `${file}: ${link}`);
  });
  expect(broken).toEqual([]);
});

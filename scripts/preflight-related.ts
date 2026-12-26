import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

const maxSpecs = 8;
const specRe =
  /^apps\/web\/e2e\/(?!.*(?:captures|authentik-checklist)\.spec\.ts$).+\.spec\.ts$/;
const relRe = /(?:from\s+|import\s*\(?\s*)["'](\.[^"']+)["']/g;
const apiRe = /["'`](\/(?:api\/v1|oauth|\.well-known|mcp)[^"'`\n]*)["'`]/g;
const schemaRe = /import\s*\{([^}]+)\}\s*from\s*["']@resolay\/schema["']/g;
const localRe = /import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/g;
const skipHelper =
  /\/(sign-in|people|api|test|instance|layout|unrecorded)\.ts$/;
const navRe =
  /<Link\b[^>]*\bto="(\/settings\/[^"]+)"[^>]*>\s*([^<{]+?)\s*<\/Link>/g;
const linkRe =
  /getByRole\(\s*["']link["']\s*,\s*\{\s*name:\s*["']([^"']+)["']/g;
const read = (r: string, f: string) => readFileSync(join(r, f), "utf8");

function filesIn(r: string, dir: string, re: RegExp) {
  const full = join(r, dir);
  return existsSync(full)
    ? readdirSync(full, { recursive: true, encoding: "utf8" })
        .map((p) => posix.join(dir, p.replaceAll("\\", "/")))
        .filter((p) => re.test(p))
    : [];
}

function relImports(r: string, f: string, t: string) {
  const dir = posix.dirname(f);
  return [...t.matchAll(relRe)].flatMap(([, s = ""]) => {
    const b = posix.normalize(posix.join(dir, s));
    const h = [b, `${b}.ts`, `${b}.tsx`].find((c) => existsSync(join(r, c)));
    return h ? [h] : [];
  });
}

function reacher(r: string, files: string[], stop: Set<string>) {
  const rev = new Map<string, string[]>();
  for (const f of files)
    for (const d of relImports(r, f, read(r, f)))
      rev.set(d, [...(rev.get(d) ?? []), f]);
  return (start: string) => {
    const seen = new Set([start]);
    for (const q = [start]; q.length > 0; )
      for (const p of rev.get(q.pop() ?? "") ?? [])
        if (!stop.has(p) && !seen.has(p)) {
          seen.add(p);
          q.push(p);
        }
    return seen;
  };
}

function schemaPaths(r: string) {
  const map = new Map<string, string[]>();
  for (const f of filesIn(r, "packages/schema/src", /\.ts$/)) {
    const t = read(r, f);
    for (const [, n = "", v = ""] of t.matchAll(
      /export const (\w+)\s*=\s*["'](\/[^"']+)["']/g,
    ))
      map.set(n, [v]);
    for (const m of t.matchAll(
      /export const (\w+)\s*=\s*(createRoute|teamRoutes|projectAndTeamRoutes)\s*\(/g,
    )) {
      const s = t.slice(m.index ?? 0, (m.index ?? 0) + 800);
      const p =
        m[2] === "createRoute"
          ? [s.match(/\bpath:\s*["'`]([^"'`]+)["'`]/)?.[1] ?? ""].filter(
              Boolean,
            )
          : [...s.matchAll(apiRe)].map((x) => x[1] ?? "");
      if (p.length) map.set(m[1] ?? "", p);
    }
  }
  return map;
}

function toRegex(pat: string, web: boolean) {
  const e = pat.replaceAll(/[.+^()|[\]\\]/g, "\\$&");
  const s = web
    ? e
        .replaceAll(/\/\{-\$\w+\}/g, "(?:/[^/?#]+)?")
        .replaceAll(/\$\w+/g, "[^/?#]+")
        .replaceAll(/\$(?=\/|$)/g, ".*")
    : e.replaceAll(/\{[^}]+\}/g, "[^/?#]+").replaceAll(/\*/g, ".*");
  return new RegExp(web ? `^${s}/?(?:[?#]|$)` : `^${s}(?:[?#]|$)`);
}

function schemaIds(t: string) {
  return [...t.matchAll(schemaRe)].flatMap(([, n = ""]) =>
    n
      .split(",")
      .map(
        (p) =>
          p
            .replace(/\btype\b/g, "")
            .trim()
            .split(/\s+as\s+/)[0] ?? "",
      )
      .filter(Boolean),
  );
}

type Route = { parent: string | null; raw: string | null; files: string[] };

export function narrowE2eSpecs(
  root: string,
  e2ePaths: readonly string[],
): { specs?: string[]; reason?: string } {
  const router = "apps/web/src/router.tsx";
  const main = "apps/web/src/main.tsx";
  if (!existsSync(join(root, router))) return { reason: "router.tsx missing" };
  const consts = schemaPaths(root);
  const rText = read(root, router);
  const rImps: [RegExp, string][] = [...rText.matchAll(localRe)].flatMap(
    ([, names = "", src = ""]) => {
      const target = posix.normalize(posix.join("apps/web/src", src));
      return names.split(",").flatMap((p) => {
        const id = p
          .replace(/\btype\b/g, "")
          .trim()
          .split(/\s+as\s+/)
          .pop();
        return id ? [[new RegExp(`\\b${id.trim()}\\b`), target]] : [];
      });
    },
  );
  const used = (s: string) =>
    rImps.filter(([re]) => re.test(s)).map(([, f]) => f);
  const routes = new Map<string, Route>();
  for (const [, name = "", body = ""] of rText.matchAll(
    /const (\w+)\s*=\s*createRoute\(\{([\s\S]*?)\n\}\);/g,
  )) {
    const lit = body.match(/\bpath:\s*["']([^"']+)["']/)?.[1];
    const id = lit ? undefined : body.match(/\bpath:\s*(\w+)/)?.[1];
    routes.set(name, {
      parent: body.match(/getParentRoute:\s*\(\)\s*=>\s*(\w+)/)?.[1] ?? null,
      raw: lit ?? (id ? (consts.get(id)?.[0] ?? null) : null),
      files: used(body),
    });
  }
  for (const [fn, parent] of [
    ["myTasksListRoute", "myTasksRoute"],
    ["teamViewRoute", "projectRoute"],
  ] as const) {
    const files = used(
      rText.match(new RegExp(`function ${fn}[\\s\\S]*?\\n\\}`))?.[0] ?? "",
    );
    let i = 0;
    for (const [, raw = ""] of rText.matchAll(
      new RegExp(`${fn}\\(\\s*["']([^"']+)["']`, "g"),
    ))
      routes.set(`${fn}_${i++}`, { parent, raw, files });
  }
  const shared = new Set([
    router,
    main,
    ...(existsSync(join(root, main))
      ? relImports(root, main, read(root, main)).filter((d) => d !== router)
      : []),
    ...(routes.get("appRoute")?.files ?? []),
    ...used(rText.match(/const rootRoute[\s\S]*?\n\}\);/)?.[0] ?? ""),
    ...used(
      rText.match(/export function createAppRouter[\s\S]*?\n\}/)?.[0] ?? "",
    ),
  ]);
  const shell = "apps/web/src/shell/app-shell.tsx";
  const nav = new Map(
    existsSync(join(root, shell))
      ? [...read(root, shell).matchAll(navRe)].map(
          ([, to = "", l = ""]) =>
            [l.replaceAll("&amp;", "&").trim(), to] as const,
        )
      : [],
  );
  const pathsIn = (t: string) => [
    ...[...t.matchAll(/["'`]([^"'`\n]*?)["'`]/g)]
      .map(([, r = ""]) => r)
      .filter((r) => r.startsWith("/") && !/^\/(?:api|\.well-known)\//.test(r))
      .map((r) => r.replaceAll(/\$\{[^}]+\}/g, "PARAM").split(/[?#]/)[0] ?? ""),
    ...[...t.matchAll(linkRe)]
      .map(([, l = ""]) => nav.get(l) ?? "")
      .filter(Boolean),
  ];
  const specs = filesIn(root, "apps/web/e2e", specRe).map((s) => {
    const t = read(root, s);
    const extra = relImports(root, s, t)
      .filter((d) => !skipHelper.test(d))
      .flatMap((d) => pathsIn(read(root, d)));
    return [s.slice(9), [...new Set([...pathsIn(t), ...extra])]] as const;
  });
  const reach = reacher(
    root,
    filesIn(root, "apps/web/src", /\.(?:ts|tsx|css)$/).filter(
      (p) => !/\.test\.tsx?$/.test(p),
    ),
    new Set([router]),
  );
  const selected = new Set<string>();
  for (const file of e2ePaths) {
    if (specRe.test(file)) {
      selected.add(file.slice(9));
      continue;
    }
    if (!file.startsWith("apps/web/src/") || !existsSync(join(root, file)))
      return { reason: `${file} is outside apps/web/src` };
    if (shared.has(file))
      return { reason: `${file} is shared across all routes` };
    const reached = reach(file);
    const hitShared = [...shared].find((g) => reached.has(g));
    if (hitShared)
      return {
        reason: `${file} reaches shared shell (${posix.basename(hitShared)})`,
      };
    const regexes: RegExp[] = [];
    for (const [name, route] of routes) {
      if (route.raw === null) continue;
      let hit = false;
      const parts: string[] = [];
      for (
        let c: Route | undefined = route, n: string | null = name;
        c;
        n = c.parent, c = n ? routes.get(n) : undefined
      ) {
        if (c.raw) parts.unshift(c.raw);
        if (
          n !== "appRoute" &&
          n !== "rootRoute" &&
          c.files.some((f) => reached.has(f))
        )
          hit = true;
      }
      if (!hit) continue;
      const j = parts.join("").replaceAll("//", "/");
      regexes.push(
        toRegex(j.length > 1 && j.endsWith("/") ? j.slice(0, -1) : j, true),
      );
    }
    if (regexes.length === 0) return { reason: `no route imports ${file}` };
    for (const [spec, paths] of specs)
      if (paths.some((p) => regexes.some((re) => re.test(p))))
        selected.add(spec);
  }
  if (selected.size === 0)
    return { reason: "no spec opens the matched routes" };
  if (selected.size > maxSpecs)
    return { reason: `matches ${selected.size} specs (limit ${maxSpecs})` };
  return { specs: [...selected].sort() };
}

export function narrowServerTests(
  root: string,
  serverFiles: readonly string[],
): string[] | undefined {
  const app = "apps/server/src/http/app.ts";
  if (serverFiles.length === 0 || !existsSync(join(root, app)))
    return undefined;
  const consts = schemaPaths(root);
  const src = filesIn(root, "apps/server/src", /\.ts$/);
  const core = new Set([
    app,
    ...relImports(root, app, read(root, app)).filter(
      (f) => !f.startsWith("apps/server/src/http/routes/"),
    ),
  ]);
  const reach = reacher(root, src, core);
  const routeRes = new Map(
    src
      .filter((f) => f.startsWith("apps/server/src/http/routes/"))
      .map((rf) => {
        const t = read(root, rf);
        const pats = new Set([
          ...schemaIds(t).flatMap((id) => consts.get(id) ?? []),
          ...[...t.matchAll(apiRe)].map(([, p = ""]) => p),
        ]);
        return [rf, [...pats].map((p) => toRegex(p, false))] as const;
      }),
  );
  const tests = filesIn(root, "apps/server/test", /\.test\.ts$/).map((tf) => {
    const api = new Set<string>();
    const direct = new Set<string>();
    const seen = new Set<string>();
    for (const q = [tf]; q.length > 0; ) {
      const cur = q.pop() ?? "";
      if (seen.has(cur)) continue;
      seen.add(cur);
      const t = read(root, cur);
      for (const [, p = ""] of t.matchAll(apiRe))
        api.add(p.replaceAll(/\$\{[^}]+\}/g, "PARAM").split(/[?#]/)[0] ?? "");
      for (const id of schemaIds(t))
        for (const p of consts.get(id) ?? [])
          api.add(p.replaceAll(/\{[^}]+\}/g, "PARAM"));
      for (const d of relImports(root, cur, t)) {
        if (/\/(?:client|fixtures)\.ts$/.test(d)) continue;
        if (d.startsWith("apps/server/src/") && d !== app) direct.add(d);
        else if (d.startsWith("apps/server/test/")) q.push(d);
      }
    }
    return { tf, api: [...api], direct: [...direct] };
  });
  const selected = new Set<string>();
  for (const file of serverFiles) {
    if (!existsSync(join(root, file)) || core.has(file)) return undefined;
    const reached = reach(file);
    const regexes = [...reached].flatMap((r) => routeRes.get(r) ?? []);
    const hits = tests.filter(
      ({ api, direct }) =>
        direct.some((d) => reached.has(d)) ||
        (regexes.length > 0 &&
          api.some((p) => regexes.some((re) => re.test(p)))),
    );
    if (hits.length === 0) return undefined;
    for (const { tf } of hits) selected.add(tf);
  }
  return selected.size > 0 ? [...selected].sort() : undefined;
}

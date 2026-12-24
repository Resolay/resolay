import { ValidationProblem } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";

export function textOf(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

export function fieldErrors(error: unknown): Map<string, string> {
  if (!isProblem(error, "validation")) return new Map();
  const parsed = ValidationProblem.safeParse(error.problem);
  if (!parsed.success) return new Map();
  return new Map(
    parsed.data.errors
      .filter((issue) => issue.in === "body")
      .map((issue) => [issue.pointer, issue.detail]),
  );
}

export function errorAt(
  errors: ReadonlyMap<string, string>,
  pointer: string,
): string | undefined {
  for (const [at, detail] of errors) {
    if (at === pointer || at.startsWith(`${pointer}/`)) return detail;
  }
  return undefined;
}

export function tokenInHash(hash: string): string | null {
  return new URLSearchParams(hash.replace(/^#/, "")).get("token") || null;
}

export function localPath(target: string | undefined): string | null {
  if (target === undefined) return null;
  const url = URL.parse(target, location.origin);
  if (url?.origin !== location.origin) return null;
  const path = url.pathname + url.search + url.hash;
  return path.startsWith("//") ? null : path;
}

export function returnAfterSignIn(target: string | undefined): {
  href: string;
  reloadDocument: boolean;
} {
  const href = localPath(target) ?? "/";
  return { href, reloadDocument: href.startsWith("/oauth/") };
}

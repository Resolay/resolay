export function hits<T>(all: readonly T[], q: string, get: (a: T) => string) {
  const text = (a: T) => get(a).toLowerCase();
  const query = q.toLowerCase();
  const words = (a: T) => text(a).split(/[^\p{L}\p{M}\p{N}]+/u);
  const first = (a: T) => Number(words(a).some((w) => w.startsWith(query)));
  return all
    .filter((a) => text(a).includes(query))
    .sort((a, b) => first(b) - first(a));
}

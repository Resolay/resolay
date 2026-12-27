export function hits<T>(all: readonly T[], q: string, get: (a: T) => string) {
  const word = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${RegExp.escape(q)}`, "iu");
  const first = (a: T) => Number(word.test(get(a)));
  return all
    .filter((a) => get(a).toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => first(b) - first(a));
}

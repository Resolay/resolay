const files = import.meta.glob<string>("./*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

export const corpus: readonly (readonly [name: string, source: string])[] =
  Object.entries(files).map(([path, source]) => [
    path.replace(/^\.\//, ""),
    source,
  ]);

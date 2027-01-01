const mutation = {};
const options = { removeConfirmed: true, ...mutation };

let phase = "list";
let server: number[] = [];
let cached: number[] = [];
let pending = false;
let opened = 0;
let index = 0;
let focus: number | null = null;

export const notify = (id: 0 | 1 | 2) => {
  if (phase !== "list" || server.includes(id)) return;
  server = [id, ...server];
};

export const openLast = (previousReadPending: boolean) => {
  const last = server.at(-1);
  if (phase !== "list" || server.length !== 3 || last === undefined) return;
  cached = [...server];
  index = cached.length - 1;
  opened = last;
  pending = previousReadPending;
  phase = "detail";
};

export const confirmArchive = () => {
  if (phase !== "detail") return;
  server = server.slice(0, -1);
  if (options.removeConfirmed) cached = cached.filter((id) => id !== opened);
  if (!pending) cached = [...server];
  phase = "heading";
};

export const goBack = () => {
  if (phase !== "heading") return;
  focus = cached.includes(opened)
    ? opened
    : (cached[Math.min(index, cached.length - 1)] ?? null);
  phase = "returned";
};

export const finishRead = () => {
  if (!pending) return;
  pending = false;
  cached = [...server];
  if (focus !== null && !cached.includes(focus)) focus = null;
};

export const keepsNeighborFocused = () =>
  phase !== "returned" ||
  (focus !== null && (pending || focus === server.at(-1)));

const mutation = {};
const options = { keepPending: true, ...mutation };
let write = "idle";
let shownRead = false;

export const markRead = () => {
  if (write !== "idle") return;
  write = "pending";
  shownRead = true;
};
export const refresh = () => {
  shownRead = write === "saved" || (write === "pending" && options.keepPending);
};
export const settle = (saved: boolean) => {
  if (write !== "pending") return;
  write = saved ? "saved" : "refused";
  refresh();
};
export const pendingReadStays = () => write !== "pending" || shownRead;

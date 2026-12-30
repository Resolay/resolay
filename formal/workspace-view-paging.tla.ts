const mutation = {};
export const options = { disableOnRefresh: false, ...mutation };

let refresh = "idle";
let page = "idle";
let focus = "before";

export const tabToMore = () => {
  if (focus !== "before" || (options.disableOnRefresh && refresh === "pending"))
    return;
  focus = "button";
};

export const startRefresh = () => {
  if (refresh !== "idle" || page === "pending") return;
  refresh = "pending";
  if (options.disableOnRefresh && focus === "button") focus = "lost";
};

export const pressMore = () => {
  if (page === "pending" || focus !== "button") return;
  if (refresh === "pending") refresh = "canceled";
  page = "pending";
};

export const finishRefresh = () => {
  if (refresh === "pending" || refresh === "canceled") refresh = "finished";
};

export const finishPage = () => {
  if (page !== "pending") return;
  page = "loaded";
  focus = "task";
};

export const failPage = () => {
  if (page === "pending") page = "failed";
};

export const pagingKeepsFocus = () =>
  focus === (page === "loaded" ? "task" : "button") ||
  (page === "idle" && focus === "before");

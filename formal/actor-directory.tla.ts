const mutation = {};
const options = { replaceListOnDirectoryFailure: false, ...mutation };
let tasks = "loading";
let directory = "first page";
let screen = "loading";

export const receiveTasks = () => {
  if (tasks !== "loading") return;
  tasks = "loaded";
  screen =
    directory === "failed" && options.replaceListOnDirectoryFailure
      ? "error"
      : "list";
};
export const failTasks = () => {
  if (tasks !== "loading") return;
  tasks = "failed";
  screen = "error";
};
export const requestLaterPage = () => {
  if (directory === "first page") directory = "later page";
};
export const failLaterPage = () => {
  if (directory !== "later page") return;
  directory = "failed";
  if (options.replaceListOnDirectoryFailure && screen === "list")
    screen = "error";
};
export const taskReadDecidesScreen = () =>
  (tasks !== "loaded" || screen === "list") &&
  (tasks !== "failed" || screen === "error");

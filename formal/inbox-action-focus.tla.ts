const mutation = {};
const options = { keepMovedFocus: true, ...mutation };
let answer = false;
let markdown = false;
let moved = false;
let focus = "page";

function settle() {
  if (answer && markdown && (!moved || !options.keepMovedFocus))
    focus = "target";
}

export const receiveAnswer = () => {
  if (answer) return;
  answer = true;
  settle();
};
export const loadMarkdown = () => {
  if (markdown) return;
  markdown = true;
  settle();
};
export const focusTitle = () => {
  moved = true;
  focus = "title";
};
export const focusFollowsTheLatestAction = () =>
  focus === (moved ? "title" : answer && markdown ? "target" : "page");

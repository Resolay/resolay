type Route = "path" | "body";

const mutation = {};
const linkOptions = { answerFromDeletedRow: true, ...mutation };

let stored = true;
const found: Record<Route, boolean | null> = { path: null, body: null };
const answers: Record<Route, "signed-in" | "refused" | null> = {
  path: null,
  body: null,
};

export const findLink = (route: Route) => {
  if (found[route] !== null) return;
  found[route] = stored;
  if (!stored) answers[route] = "refused";
};

export const deleteLink = (route: Route) => {
  if (!found[route] || answers[route]) return;
  const deleted = stored;
  stored = false;
  answers[route] =
    deleted || !linkOptions.answerFromDeletedRow ? "signed-in" : "refused";
};

export const linkSignsInOnce = () =>
  answers.path !== "signed-in" || answers.body !== "signed-in";

export const linkTokenCoverage = {
  get secondUseRefused() {
    return (
      found.path === true &&
      answers.path === "refused" &&
      answers.body === "signed-in"
    );
  },
};

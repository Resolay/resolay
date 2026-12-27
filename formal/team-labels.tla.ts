const mutation = {};
const options = { waitForLabels: false, ...mutation };
let tasks = false;
let statuses = false;
let first = false;
let second = false;
let shown = false;

function render() {
  shown = tasks && statuses && (!options.waitForLabels || (first && second));
}

export const loadTasks = () => {
  tasks = true;
  render();
};
export const loadStatuses = () => {
  if (!tasks) return;
  statuses = true;
  render();
};
export const loadLabels = (team: 1 | 2) => {
  if (!tasks) return;
  if (team === 1) first = true;
  else second = true;
  render();
};
export const rowsBeforeLabels = () => shown === (tasks && statuses);

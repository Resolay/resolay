type Title = 0 | 1;
type Request = { title: Title; key: number; reached: boolean };

const mutation = {};
const subTaskQueueOptions = {
  waitForAnswer: true,
  keepKey: true,
  keepUnsaved: true,
  ...mutation,
};

const maxRequests = 3;
const queue: Title[] = [];
const awaited: Title[] = [];
const failed: Title[] = [];
const everFailed = [false, false];
const requests: Request[] = [];
const made: { title: Title; key: number }[] = [];
let typed = 0;

export const enterTitle = () => {
  if (typed === 2) return;
  queue.push(typed as Title);
  typed += 1;
};

export const sendNext = () => {
  const [title] = queue;
  if (title === undefined || requests.length === maxRequests) return;
  if (subTaskQueueOptions.waitForAnswer && awaited.length > 0) return;
  queue.shift();
  awaited.push(title);
  const key = subTaskQueueOptions.keepKey ? title : requests.length;
  requests.push({ title, key, reached: false });
};

export const reachServer = (request: 0 | 1 | 2) => {
  const arriving = requests[request];
  if (!arriving || arriving.reached) return;
  arriving.reached = true;
  const { title, key } = arriving;
  if (made.every((task) => task.key !== key)) made.push({ title, key });
};

export const receiveAnswer = (title: Title) => {
  const at = awaited.indexOf(title);
  if (at < 0 || made.every((task) => task.title !== title)) return;
  awaited.splice(at, 1);
};

export const loseAnswer = (title: Title) => {
  const at = awaited.indexOf(title);
  if (at < 0) return;
  awaited.splice(at, 1);
  if (subTaskQueueOptions.keepUnsaved) failed.push(title);
  everFailed[title] = true;
};

export const sendAgain = (title: Title) => {
  const at = failed.indexOf(title);
  if (at < 0) return;
  failed.splice(at, 1);
  queue.push(title);
};

export const noSubTaskIsMadeTwice = () =>
  made.every((task, at) =>
    made.every((other, index) => index === at || other.title !== task.title),
  );

export const everyTypedTitleIsAccountedFor = () =>
  ([0, 1] as const).every(
    (title) =>
      title >= typed ||
      queue.includes(title) ||
      awaited.includes(title) ||
      failed.includes(title) ||
      made.some((task) => task.title === title),
  );

export const titlesAreSavedInTheOrderTyped = () =>
  made.every(
    (task, at) =>
      everFailed[task.title] ||
      made.every(
        (other, index) =>
          index <= at || everFailed[other.title] || other.title > task.title,
      ),
  );

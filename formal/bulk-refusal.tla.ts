type Write = 0 | 1;

const mutation = {};
const options = { keepOnlyNewestWrite: false, ...mutation };
const started = [false, false];
const pending = [false, false];
let lastStarted: Write | null = null;
let lastRefusal: Write | null = null;
let displayed: Write | null = null;

export const startWrite = (write: Write) => {
  if (started[write]) return;
  started[write] = true;
  pending[write] = true;
  lastStarted = write;
  lastRefusal = null;
  displayed = null;
};

export const finishWrite = (write: Write, refused: boolean) => {
  if (!pending[write]) return;
  pending[write] = false;
  if (!refused) return;
  lastRefusal = write;
  if (!options.keepOnlyNewestWrite || lastStarted === write) displayed = write;
};

export const dismiss = () => {
  lastRefusal = null;
  displayed = null;
};

export const reportsLastRefusal = () => displayed === lastRefusal;

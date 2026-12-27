const mutation = {};
const options = { archiveOpened: true, ...mutation };

let latest = 0;
let sent = false;
let archivedThrough = -1;
let undone = false;

export const arrive = () => {
  latest = 1;
};

export const giveBack = (confirmed: boolean) => {
  sent ||= confirmed;
};

export const archive = () => {
  if (sent && archivedThrough < 0 && !undone)
    archivedThrough = options.archiveOpened ? 0 : latest;
};

export const undo = () => {
  if (archivedThrough < 0) return;
  archivedThrough = -1;
  undone = true;
};

export const giveBackPreservesNewNotifications = () => archivedThrough < 1;

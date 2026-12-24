type Role = "admin" | "member";
type Client = "first" | "second";
type Write = {
  phase: "accepted" | "holding" | "checked" | "done";
  allowed: boolean;
};

const mutation = {};
const roleOptions = { holdRole: true, ...mutation };

let role: Role = "admin";
let demotion: "none" | "changing" | "committed" = "none";
const writes: Record<Client, Write | null> = { first: null, second: null };
const stored: { client: Client; roleAtCommit: Role }[] = [];

function holdsRole(write: Write | null): boolean {
  return (
    roleOptions.holdRole &&
    (write?.phase === "holding" || write?.phase === "checked")
  );
}

export const acceptWrite = (client: Client) => {
  if (writes[client] || role !== "admin") return;
  writes[client] = { phase: "accepted", allowed: false };
};

export const holdRole = (client: Client) => {
  const write = writes[client];
  if (write?.phase !== "accepted") return;
  if (roleOptions.holdRole && demotion === "changing") return;
  writes[client] = { ...write, phase: "holding" };
};

export const checkAccess = (client: Client) => {
  const write = writes[client];
  if (write?.phase !== "holding") return;
  writes[client] = { phase: "checked", allowed: role === "admin" };
};

export const commitWrite = (client: Client) => {
  const write = writes[client];
  if (write?.phase !== "checked") return;
  if (write.allowed) stored.push({ client, roleAtCommit: role });
  writes[client] = { ...write, phase: "done" };
};

export const beginDemotion = () => {
  if (demotion !== "none" || Object.values(writes).some(holdsRole)) return;
  demotion = "changing";
};

export const commitDemotion = () => {
  if (demotion !== "changing") return;
  role = "member";
  demotion = "committed";
};

export const storedWriteHadAdminRole = () =>
  stored.every(({ roleAtCommit }) => roleAtCommit === "admin");

export const roleRecheckCoverage = {
  get bothOrders() {
    return (
      stored.length === 1 &&
      Object.values(writes).every((write) => write?.phase === "done")
    );
  },
};

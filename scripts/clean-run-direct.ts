import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const cache = join(homedir(), ".cache", "resolay");
const removal = { recursive: true, force: true, maxRetries: 10 };
const unsetOrInMemory = ["", 0x01021994, 0x858458f6];
const { TMPDIR = "" } = process.env;
const fileSystem = TMPDIR && fs.statfsSync(TMPDIR).type;
export let runFolder: string | undefined;

function runs(user: string): boolean {
  try {
    return process.kill(Number(user.replace("runner", "")), 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

if (dirname(TMPDIR) !== cache && unsetOrInMemory.includes(fileSystem)) {
  fs.mkdirSync(cache, { recursive: true });
  for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
    const owner = /^resolay-(\d+)-\w{6}$/.exec(entry.name)?.[1];
    if (!owner || !entry.isDirectory()) continue;
    const left = join(cache, entry.name);
    const users = [owner, ...fs.globSync("runner-*", { cwd: left })];
    if (!users.some(runs)) fs.rm(left, removal, () => {});
  }
  const folder = fs.mkdtempSync(join(cache, `resolay-${process.pid}-`));
  process.env.TMPDIR = runFolder = folder;
  process.on("exit", () => fs.rmSync(folder, removal));
}

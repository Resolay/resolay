import { existsSync, rmSync } from "node:fs";
import { expect, onTestFinished, test } from "vitest";
import { createSandbox } from "./cleanup-sandbox.ts";
import type {
  Delivery,
  ProcessEntry,
  ProcessTable,
} from "./process-signals.ts";

const self = 100;
const uid = 1234;
const started: ProcessEntry = {
  pid: 200,
  startTime: "5000",
  name: "node",
  state: "S",
  parent: self,
  uid,
};

function tableWhereSignalsAre(delivery: Delivery) {
  const running = new Map([[started.pid, started]]);
  const sent: NodeJS.Signals[] = [];
  const table: ProcessTable = {
    self,
    uid,
    ids: () => [...running.keys()],
    entry: (pid) => running.get(pid),
    command: () => ["node", "runner.js"],
    sendIfStill: (target, signal) => {
      sent.push(signal);
      if (delivery === "sent") running.delete(target.pid);
      return delivery;
    },
  };
  return { table, sent };
}

function sandboxOver(table: ProcessTable) {
  const box = createSandbox(() => {}, table);
  onTestFinished(() => rmSync(box.root, { recursive: true, force: true }));
  box.startedHere.set(started.pid, started.startTime);
  return box;
}

test("a sandbox whose started process does not stop keeps its root, and names the root and the process it could not verify", async () => {
  const { table } = tableWhereSignalsAre("unverified");
  const box = sandboxOver(table);
  const removal = box.remove();
  await expect(removal).rejects.toThrow(`Kept ${box.root}`);
  await expect(removal).rejects.toThrow(
    `could not be verified, to: ${started.pid}.`,
  );
  expect(existsSync(box.temp)).toBe(true);
});

test("a sandbox whose started processes stop removes its root", async () => {
  const { table, sent } = tableWhereSignalsAre("sent");
  const box = sandboxOver(table);
  await box.remove();
  expect(sent).toEqual(["SIGKILL"]);
  expect(existsSync(box.root)).toBe(false);
});

import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import type EmbeddedPostgres from "embedded-postgres";

export type Own = (name: string, release: () => unknown) => void;

export function owned(): { own: Own; release: () => Promise<void> } {
  const releases: { name: string; release: () => unknown }[] = [];
  return {
    own: (name, release) => {
      releases.push({ name, release });
    },
    release: async () => {
      const left: Error[] = [];
      for (const { name, release } of releases.splice(0).reverse()) {
        try {
          await release();
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : String(cause);
          left.push(
            new Error(`Cleanup of ${name} failed: ${reason}`, { cause }),
          );
        }
      }
      if (left.length === 1) throw left[0];
      if (left.length > 1)
        throw new AggregateError(
          left,
          left.map(({ message }) => message).join("\n"),
        );
    },
  };
}

export async function owning<Result>(
  create: (own: Own) => Promise<Result>,
): Promise<{ result: Result; release: () => Promise<void> }> {
  const { own, release } = owned();
  try {
    return { result: await create(own), release };
  } catch (error) {
    try {
      await release();
    } catch (left) {
      throw new AggregateError([error, left], "Setup and its cleanup failed");
    }
    throw error;
  }
}

export async function stopProcess(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  await exited;
}

export function ownPostgres(own: Own, started: EmbeddedPostgres) {
  const { process } = started as unknown as { process: ChildProcess };
  started.stop = async () => {};
  own("the Postgres process", () => stopProcess(process, "SIGINT"));
}

export function temporaryDirectory(
  own: Own,
  parent: string,
  prefix: string,
): string {
  const directory = mkdtempSync(join(parent, prefix));
  own(`the directory ${directory}`, () =>
    rmSync(directory, { recursive: true }),
  );
  return directory;
}

export async function startRun(
  prefix: string,
  runner: { signals: NodeJS.Signals[]; tearsDownOnSignal: boolean },
  start: (own: Own, runDirectory: string) => Promise<void>,
): Promise<() => Promise<void>> {
  const runDirectory = mkdtempSync(join(tmpdir(), prefix));
  const exit = process.exit;
  let signalled = false;
  let started = false;
  const resumeExit = () => {
    process.exit = exit;
    for (const signal of runner.signals) process.off(signal, arrived);
  };
  const arrived = (signal: NodeJS.Signals) => {
    if (signalled) {
      console.error(
        `Interrupted again before cleanup ended. ${runDirectory} and the processes that use it may be left.`,
      );
      exit(1);
    }
    signalled = true;
    process.exit = (() => undefined) as typeof process.exit;
    if (started && runner.tearsDownOnSignal) return;
    void starting
      .then(
        ({ release }) => release(),
        () => undefined,
      )
      .catch(console.error)
      .finally(() => exit(128 + constants.signals[signal]));
  };
  for (const signal of runner.signals) process.on(signal, arrived);
  const starting = owning(async (own) => {
    own(`the run directory ${runDirectory}`, () => {
      const left = signalled ? [] : readdirSync(runDirectory);
      rmSync(runDirectory, { recursive: true });
      if (left.length > 0)
        throw new Error(`tests left ${left.join(", ")} in it`);
    });
    await start(own, runDirectory);
  });
  const { release } = await starting;
  started = true;
  return () => release().finally(resumeExit);
}

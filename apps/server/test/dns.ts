import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { Resolver } from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { onTestFinished, vi } from "vitest";
import type { ResolveName } from "../src/events/egress.ts";

export function stubLookup(hostname: string, resolve: () => LookupAddress[]) {
  const lookup = dns.lookup;
  const stub = vi.spyOn(dns, "lookup").mockImplementation(((
    ...args: [
      host: string,
      options: LookupAllOptions,
      callback: (
        error: NodeJS.ErrnoException | null,
        addresses: LookupAddress[],
      ) => void,
    ]
  ) => {
    if (args[0] === hostname && args[1]?.all) {
      setImmediate(() => args[2](null, resolve()));
    } else {
      lookup(...args);
    }
  }) as typeof lookup);
  syncBuiltinESMExports();
  const answered = (["resolve4", "resolve6"] as const).map((question) =>
    vi.spyOn(Resolver.prototype, question).mockResolvedValue([]),
  );
  onTestFinished(() => {
    for (const question of answered) question.mockRestore();
    stub.mockRestore();
    syncBuiltinESMExports();
  });
}

export function heldNames() {
  const open = new Map<string, Parameters<ResolveName>[2]>();
  const asked: string[] = [];
  const starts = new Map<string, PromiseWithResolvers<void>>();
  const start = (hostname: string) => {
    const known = starts.get(hostname) ?? Promise.withResolvers<void>();
    starts.set(hostname, known);
    return known;
  };
  const end = (
    hostname: string,
    error: NodeJS.ErrnoException | null,
    addresses: LookupAddress[],
  ) => {
    const callback = open.get(hostname);
    open.delete(hostname);
    callback?.(error, addresses);
  };
  const names = {
    asked,
    mostOpen: 0,
    answering: null as string | null,
    resolveName: ((hostname, _options, callback) => {
      asked.push(hostname);
      open.set(hostname, callback);
      names.mostOpen = Math.max(names.mostOpen, open.size);
      start(hostname).resolve();
      if (names.answering) names.answer(hostname, names.answering);
    }) satisfies ResolveName,
    started: (hostname: string) => start(hostname).promise,
    answer: (hostname: string, address: string) =>
      end(hostname, null, [{ address, family: 4 }]),
    fail: (hostname: string) =>
      end(hostname, Object.assign(new Error(), { code: "ENOTFOUND" }), []),
    failAll: () => {
      for (const hostname of [...open.keys()]) names.fail(hostname);
    },
    fallSilent: () => {
      names.answering = null;
      asked.length = 0;
      starts.clear();
    },
  };
  return names;
}

export function holdDnsLookups() {
  const names = heldNames();
  const lookup = dns.lookup;
  const stub = vi.spyOn(dns, "lookup").mockImplementation(((
    ...asked: Parameters<ResolveName>
  ) => {
    if (asked[0] === "localhost") lookup(...asked);
    else names.resolveName(...asked);
  }) as typeof lookup);
  syncBuiltinESMExports();
  const sorted = (["resolve4", "resolve6"] as const).map((question) =>
    vi
      .spyOn(Resolver.prototype, question)
      .mockImplementation((hostname: string) =>
        hostname.startsWith("silent")
          ? Promise.reject(Object.assign(new Error(), { code: "ETIMEOUT" }))
          : question === "resolve4"
            ? Promise.resolve(["203.0.113.7"])
            : Promise.reject(Object.assign(new Error(), { code: "ENODATA" })),
      ),
  );
  onTestFinished(() => {
    names.failAll();
    for (const question of sorted) question.mockRestore();
    stub.mockRestore();
    syncBuiltinESMExports();
  });
  return names;
}

export function fakeDeadlines() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

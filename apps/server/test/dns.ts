import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { Resolver } from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { onTestFinished, vi } from "vitest";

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

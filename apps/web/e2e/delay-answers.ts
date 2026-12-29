import { hash } from "node:crypto";
import { createServer, request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

export function delayAnswers(port: number, seed: string) {
  const counts = new Map<string, number>();
  return createServer((req, res) => {
    const { method, url = "/", headers } = req;
    if (url === "/reset-delays" && method === "POST") {
      counts.clear();
      res.end();
      return;
    }

    let delay = 0;
    if (
      url.startsWith("/api/") &&
      headers["user-agent"]?.startsWith("Mozilla/")
    ) {
      const path = url.split("?")[0]?.replace(/[a-f0-9-]{36}/gi, ":id");
      const key = `${method} ${path}`;
      const index = (counts.get(key) ?? 0) + 1;
      counts.set(key, index);
      const n = hash(
        "sha256",
        `${seed} ${key} ${index}`,
        "buffer",
      ).readUInt32BE();
      if (n % 100 < 6) delay = 300 + (n % 301);
      else if (n % 100 < 30) delay = 50 + (n % 101);
    }

    const upstream = request(
      { host: "127.0.0.1", port, method, path: url, headers },
      async (answer) => {
        if (delay) await sleep(delay);
        if (res.destroyed) return;
        res.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
}

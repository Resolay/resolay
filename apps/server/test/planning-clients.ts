import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, onTestFinished } from "vitest";

export const source = "--conditions=@resolay/source";
export const at = (path: string) =>
  fileURLToPath(new URL(path, import.meta.url));
const resolay = [source, at("../../../packages/cli/src/main.ts")];
export function clientsOf(
  url: string,
  token: string,
  resource: "initiative" | "milestone" | "commitment",
) {
  const env = { RESOLAY_URL: url, RESOLAY_TOKEN: token };
  const cli = async (args: string[], input?: object) => {
    const child = spawn(process.execPath, [...resolay, resource, ...args], {
      env,
    });
    child.stdin.end(JSON.stringify(input));
    const [stdout, stderr] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      once(child, "close"),
    ]);
    return JSON.parse(stdout || stderr) as unknown;
  };
  const connect = async (endpoint: "stdio" | "/mcp" | "/mcp/readonly") => {
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(
      endpoint === "stdio"
        ? new StdioClientTransport({
            command: process.execPath,
            args: [...resolay, "mcp"],
            env,
            stderr: "pipe",
          })
        : new StreamableHTTPClientTransport(new URL(endpoint, url), {
            requestInit: { headers: { authorization: `Bearer ${token}` } },
          }),
    );
    onTestFinished(() => mcp.close());
    return mcp;
  };
  return { cli, connect };
}

export async function toolAnswer(mcp: Client, name: string, args: object) {
  const answer = await mcp.callTool({ name, arguments: { ...args } });
  expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();
  return answer.structuredContent;
}

export async function resourceAnswer(mcp: Client, uri: string) {
  const [content] = (await mcp.readResource({ uri })).contents;
  return JSON.parse(content && "text" in content ? content.text : "");
}

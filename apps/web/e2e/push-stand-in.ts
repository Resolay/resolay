import http, { type RequestOptions } from "node:http";
import https from "node:https";
import { pushServiceAddress } from "./instance.ts";

const request = https.request;

https.request = ((url: URL, options: RequestOptions, ...rest: []) => {
  if (url.hostname !== pushServiceAddress)
    return request(url, options, ...rest);
  const local = new URL(url.pathname, `http://127.0.0.1:${url.port}`);
  const { method, headers } = options;
  const sent = http.request(local, { method, headers }, ...rest);
  sent.once("socket", (socket) =>
    socket.once("connect", () => socket.emit("secureConnect")),
  );
  return sent;
}) as typeof https.request;

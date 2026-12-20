import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";

export type FakeAccount<User> = {
  password: string;
  consent: boolean;
  user: User;
};

export type FakeLogin<User> = {
  accounts: ReadonlyMap<string, FakeAccount<User>>;
  passwordOnIdentification?: boolean;
};

type Stage = "identification" | "password" | "consent";

type Flow<User> = {
  stage: Stage | "done";
  login: string | null;
  error: string | null;
  finish: (user: User) => string;
};

const flowPath = "/if/flow/default-authentication-flow/";
const sessionCookie = "authentik_session";

function shadow(tag: string, content: string): string {
  return `<${tag}><template shadowrootmode="open">${content}</template></${tag}>`;
}

function stageForm(content: string, action: string, error: string | null) {
  const message =
    error === null
      ? ""
      : `<p class="pf-c-form__helper-text pf-m-error">${error}</p>`;
  return `<form class="pf-c-form" method="post">${message}${content}<button type="submit" class="pf-c-button pf-m-primary pf-m-block">${action}</button></form>`;
}

function passwordInput(id: string): string {
  return `<ak-flow-input-password><label for="${id}">Password</label><input name="password" id="${id}" type="password" autocomplete="current-password" required></ak-flow-input-password>`;
}

const helperForm = `<script>
const helper = document.createElement("form");
for (const [name, type, autocomplete] of [["username", "text", "username"], ["password", "password", "current-password"], ["code", "text", "one-time-code"]]) {
  const input = document.createElement("input");
  input.name = name;
  input.type = type;
  input.autocomplete = autocomplete;
  helper.append(input);
}
document.documentElement.append(helper);
</script>`;

function page(executor: string, after = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>authentik</title></head><body>${shadow("ak-flow-executor", executor)}${after}</body></html>`;
}

function stagePage<User>(flow: Flow<User>, passwordOnIdentification: boolean) {
  switch (flow.stage) {
    case "identification":
      return page(
        shadow(
          "ak-stage-identification",
          stageForm(
            `<label for="uid">Email or Username</label><input id="uid" name="uidField" type="text" autocomplete="username" required>${passwordOnIdentification ? passwordInput("ak-stage-identification-password") : ""}`,
            "Log in",
            flow.error,
          ),
        ),
        passwordOnIdentification ? "" : helperForm,
      );
    case "password":
      return page(
        shadow(
          "ak-stage-password",
          stageForm(
            passwordInput("ak-stage-password-input"),
            "Continue",
            flow.error,
          ),
        ),
      );
    case "consent":
      return page(
        shadow(
          "ak-stage-consent",
          stageForm(
            "<p>Resolay will be able to read your email and profile.</p>",
            "Continue",
            null,
          ),
        ),
      );
    case "done":
      throw new Error("A finished flow has no stage");
  }
}

function redirectPage(to: string): string {
  const target = JSON.stringify(to).replaceAll("<", "\\u003c");
  return page(
    shadow("ak-stage-redirect", "<p>Redirecting…</p>"),
    `<script>window.location.assign(${target});</script>`,
  );
}

function cookieOf(request: IncomingMessage, name: string): string | null {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

function html(response: ServerResponse, body: string, headers = {}): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(body);
}

export function fakeAuthentikLogin<User>(login: FakeLogin<User>) {
  const flows = new Map<string, Flow<User>>();
  const sessions = new Map<string, string>();
  const passwordOnIdentification = login.passwordOnIdentification ?? false;

  function afterSignIn(flow: Flow<User>, account: FakeAccount<User>) {
    flow.stage = account.consent ? "consent" : "done";
    flow.error = null;
  }

  function show(
    response: ServerResponse,
    flow: Flow<User>,
    id: string,
    resumed: boolean,
  ) {
    if (flow.stage !== "done") {
      return html(response, stagePage(flow, passwordOnIdentification));
    }
    if (!resumed) {
      return html(response, redirectPage(`${flowPath}?flow=${id}&resume=1`));
    }
    flows.delete(id);
    const account =
      flow.login === null ? undefined : login.accounts.get(flow.login);
    if (!account) throw new Error("A finished flow has an account");
    response.writeHead(302, { location: flow.finish(account.user) });
    response.end();
  }

  function submit(flow: Flow<User>, form: URLSearchParams): string | null {
    switch (flow.stage) {
      case "identification": {
        const uid = form.get("uidField") ?? "";
        const account = login.accounts.get(uid);
        if (!account) {
          flow.error = "Failed to authenticate.";
          return null;
        }
        flow.login = uid;
        if (!passwordOnIdentification) {
          flow.stage = "password";
          flow.error = null;
          return null;
        }
        if (form.get("password") !== account.password) {
          flow.error = "Failed to authenticate.";
          return null;
        }
        afterSignIn(flow, account);
        return uid;
      }
      case "password": {
        const account = login.accounts.get(flow.login ?? "");
        if (!account || form.get("password") !== account.password) {
          flow.error = "Invalid password";
          return null;
        }
        afterSignIn(flow, account);
        return flow.login;
      }
      case "consent":
        flow.stage = "done";
        return null;
      case "done":
        return null;
    }
  }

  return {
    begin(
      request: IncomingMessage,
      response: ServerResponse,
      finish: (user: User) => string,
    ): void {
      const id = randomBytes(12).toString("base64url");
      const known = sessions.get(cookieOf(request, sessionCookie) ?? "");
      const account =
        known === undefined ? undefined : login.accounts.get(known);
      const flow: Flow<User> = {
        stage: "identification",
        login: known ?? null,
        error: null,
        finish,
      };
      if (account) afterSignIn(flow, account);
      flows.set(id, flow);
      response.writeHead(302, { location: `${flowPath}?flow=${id}` });
      response.end();
    },

    handles(url: URL): boolean {
      return url.pathname === flowPath;
    },

    async handle(
      request: IncomingMessage,
      response: ServerResponse,
      url: URL,
    ): Promise<void> {
      const id = url.searchParams.get("flow") ?? "";
      const flow = flows.get(id);
      if (!flow) {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("No such flow");
        return;
      }
      if (request.method !== "POST") {
        return show(response, flow, id, url.searchParams.has("resume"));
      }
      const signedIn = submit(flow, new URLSearchParams(await text(request)));
      if (signedIn === null) return show(response, flow, id, false);
      const session = randomBytes(16).toString("base64url");
      sessions.set(session, signedIn);
      response.setHeader(
        "set-cookie",
        `${sessionCookie}=${session}; Path=/; HttpOnly; SameSite=Lax`,
      );
      show(response, flow, id, false);
    },
  };
}

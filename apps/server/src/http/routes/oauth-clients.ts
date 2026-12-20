import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  clientIdPattern,
  getAdminOAuthClientRoute,
  getOAuthClientPolicyRoute,
  listAdminOAuthClientsRoute,
  registerAdminOAuthClientRoute,
  rotateAdminOAuthClientSecretRoute,
  updateAdminOAuthClientRoute,
  updateOAuthClientPolicyRoute,
} from "@resolay/schema";
import {
  disableAdminClient,
  enableAdminClient,
  findAdminClient,
  listAdminClients,
  registerAdminClient,
  rotateAdminClientSecret,
} from "../../auth/oauth/clients.ts";
import {
  applyOAuthClientPolicy,
  describeOAuthClientPolicy,
  readOAuthClientPolicy,
} from "../../auth/oauth/policy.ts";
import { redirectTargetOf } from "../../auth/oauth/redirect-uri.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman, clientInfo } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

export function registerOAuthClientRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(getOAuthClientPolicyRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    return c.json(
      describeOAuthClientPolicy(await readOAuthClientPolicy(db)),
      200,
    );
  });

  app.openapi(updateOAuthClientPolicyRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const change = c.req.valid("json");
    const by = { userId: auth.user.id, client: clientInfo(c) };
    return c.json(
      await db.transaction((tx) => applyOAuthClientPolicy(tx, change, by)),
      200,
    );
  });

  app.openapi(listAdminOAuthClientsRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor, clientIdPattern);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await listAdminClients(db, { limit, after: start.after });
    return c.json(
      pageOf(rows, limit, (row) => row),
      200,
    );
  });

  app.openapi(registerAdminOAuthClientRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const input = c.req.valid("json");
    const errors = input.redirectUris.flatMap((uri, index) =>
      redirectTargetOf(uri) === null
        ? [
            {
              in: "body" as const,
              pointer: `/redirectUris/${index}`,
              detail:
                "Use HTTPS, HTTP on a loopback host, or a private-use scheme, without a fragment or authorization response parameters.",
            },
          ]
        : [],
    );
    if (errors.length > 0) return problem(c, "validation", { errors });
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const registered = await db.transaction((tx) =>
      registerAdminClient(tx, input, by),
    );
    c.header("Cache-Control", "no-store");
    return c.json(registered, 201);
  });

  app.openapi(getAdminOAuthClientRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const client = await findAdminClient(db, c.req.valid("param").id);
    return client ? c.json(client, 200) : problem(c, "not-found");
  });

  app.openapi(updateAdminOAuthClientRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { disabled } = c.req.valid("json");
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const update = disabled ? disableAdminClient : enableAdminClient;
    const client = await db.transaction((tx) => update(tx, id, by));
    return client ? c.json(client, 200) : problem(c, "not-found");
  });

  app.openapi(rotateAdminOAuthClientSecretRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const rotated = await db.transaction((tx) =>
      rotateAdminClientSecret(tx, id, by),
    );
    if (rotated === null) return problem(c, "not-found");
    if (rotated === "oauth-client-public") return problem(c, rotated);
    c.header("Cache-Control", "no-store");
    return c.json(rotated, 200);
  });
}

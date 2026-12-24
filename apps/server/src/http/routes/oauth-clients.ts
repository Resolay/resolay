import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  approveOAuthClientDocumentRoute,
  clientIdPattern,
  disableOAuthClientApprovalRoute,
  getAdminOAuthClientRoute,
  getOAuthClientApprovalRoute,
  getOAuthClientPolicyRoute,
  listAdminOAuthClientsRoute,
  listOAuthClientApprovalsRoute,
  previewOAuthClientApprovalRoute,
  registerAdminOAuthClientRoute,
  rotateAdminOAuthClientSecretRoute,
  updateAdminOAuthClientRoute,
  updateOAuthClientPolicyRoute,
} from "@resolay/schema";
import type { Context } from "hono";
import {
  approveDocument,
  changeApprovalMaximum,
  disableApproval,
  findOAuthClientApproval,
  listOAuthClientApprovals,
  previewApproval,
} from "../../auth/oauth/approvals.ts";
import { signedInAs } from "../../auth/oauth/authorization.ts";
import {
  changeAdminClientMaximum,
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
import {
  redirectTargetOf,
  redirectUriHasCredentials,
} from "../../auth/oauth/redirect-uri.ts";
import { sha256 } from "../../auth/secrets.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeHuman,
  clientInfo,
  holdScope,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

export function registerOAuthClientRoutes(
  app: OpenAPIHono<AppEnv>,
  dependencies: AppDependencies,
): void {
  const { db } = dependencies;
  app.openapi(getOAuthClientPolicyRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    return c.json(
      await describeOAuthClientPolicy(
        db,
        await readOAuthClientPolicy(db),
        dependencies,
      ),
      200,
    );
  });

  app.openapi(updateOAuthClientPolicyRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const change = c.req.valid("json");
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const policy = await db.transaction(async (tx) => {
      await readOAuthClientPolicy(tx, { lock: "update" });
      await holdScope(tx, auth.caller);
      return applyOAuthClientPolicy(tx, change, dependencies, by);
    });
    return policy === "oauth-registration-changed"
      ? problem(c, policy, {
          detail:
            "Dynamic client registration availability changed. Check what happens to registration and confirm again.",
        })
      : c.json(policy, 200);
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
      redirectTargetOf(uri) === null || redirectUriHasCredentials(uri)
        ? [
            {
              in: "body" as const,
              pointer: `/redirectUris/${index}`,
              detail:
                "Use HTTPS, HTTP on a loopback host, or a private-use scheme, without a username, password, fragment, or authorization response parameters.",
            },
          ]
        : [],
    );
    if (errors.length > 0) return problem(c, "validation", { errors });
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const registered = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      return registerAdminClient(tx, input, by);
    });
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
    const change = c.req.valid("json");
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const client = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      if ("maximumAccess" in change)
        return changeAdminClientMaximum(tx, id, change.maximumAccess, by);
      return change.disabled
        ? disableAdminClient(tx, id, by)
        : enableAdminClient(tx, id, by);
    });
    return client ? c.json(client, 200) : problem(c, "not-found");
  });

  app.openapi(rotateAdminOAuthClientSecretRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const rotated = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      return rotateAdminClientSecret(tx, id, by);
    });
    if (rotated === null) return problem(c, "not-found");
    if (rotated === "oauth-client-public") return problem(c, rotated);
    c.header("Cache-Control", "no-store");
    return c.json(rotated, 200);
  });

  registerApprovalRoutes(app, dependencies);
}

function previewAdmin(c: Context<AppEnv>, userId: string) {
  const credential = c.get("caller")?.credential;
  const signedIn =
    credential?.kind === "session"
      ? signedInAs(userId, credential.sessionId)
      : {
          userId,
          sessionHash: sha256(
            c.req.header("authorization")?.replace(/^Bearer +/i, "") ?? "",
          ).toString("base64url"),
        };
  return { ...signedIn, client: clientInfo(c) };
}

function invalidApprovalField(
  c: Context<AppEnv>,
  field: "clientId" | "preview",
  detail: string,
) {
  return problem(c, "validation", {
    detail,
    errors: [{ in: "body" as const, pointer: `/${field}`, detail }],
  });
}

function registerApprovalRoutes(
  app: OpenAPIHono<AppEnv>,
  dependencies: AppDependencies,
) {
  const { db } = dependencies;
  app.openapi(previewOAuthClientApprovalRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { clientId } = c.req.valid("json");
    const preview = await previewApproval(
      db,
      clientId,
      previewAdmin(c, auth.user.id),
      dependencies,
    );
    if ("invalid" in preview)
      return invalidApprovalField(c, "clientId", preview.invalid);
    if ("detail" in preview)
      return problem(c, "client-document-invalid", { detail: preview.detail });
    c.header("Cache-Control", "no-store");
    return c.json(preview, 200);
  });

  app.openapi(approveOAuthClientDocumentRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const input = c.req.valid("json");
    const by = previewAdmin(c, auth.user.id);
    const result = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      return approveDocument(tx, input, by, dependencies);
    });
    if ("invalid" in result)
      return invalidApprovalField(c, "preview", result.invalid);
    return result.created
      ? c.json(result.approval, 201)
      : c.json(result.approval, 200);
  });

  app.openapi(listOAuthClientApprovalsRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await listOAuthClientApprovals(db, {
      limit,
      after: start.after,
    });
    return c.json(
      pageOf(rows, limit, (row) => row),
      200,
    );
  });

  app.openapi(getOAuthClientApprovalRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const approval = await findOAuthClientApproval(db, c.req.valid("param").id);
    return approval ? c.json(approval, 200) : problem(c, "not-found");
  });

  app.openapi(disableOAuthClientApprovalRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const by = { userId: auth.user.id, client: clientInfo(c) };
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const approval = await db.transaction(async (tx) => {
      await holdScope(tx, auth.caller);
      return "maximumAccess" in change
        ? changeApprovalMaximum(tx, id, change.maximumAccess, by)
        : disableApproval(tx, id, by);
    });
    return approval ? c.json(approval, 200) : problem(c, "not-found");
  });
}

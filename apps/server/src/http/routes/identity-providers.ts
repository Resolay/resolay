import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ClaimMapping,
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  listIdentityProviderPresetsRoute,
  listIdentityProvidersRoute,
  updateIdentityProviderRoute,
} from "@resolay/schema";
import { asc, eq, gt } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import {
  endpointFromFields,
  presets,
  toPresetDefinition,
} from "../../auth/sso/presets.ts";
import {
  parseProviderRow,
  type StoredOidcConfig,
  sealClientSecret,
  toIdentityProvider,
} from "../../auth/sso/providers.ts";
import { isUniqueViolation, one } from "../../db/client.ts";
import { identityProvider, uniqueConstraint } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, clientInfo } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem, validationProblem } from "../problem.ts";

export function registerIdentityProviderRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey }: AppDependencies,
): void {
  app.openapi(listIdentityProviderPresetsRoute, (c) => {
    const auth = authorize(c, "admin");
    if ("denied" in auth) return auth.denied;
    return c.json(
      { data: Object.values(presets).map(toPresetDefinition) },
      200,
    );
  });

  app.openapi(listIdentityProvidersRoute, async (c) => {
    const auth = authorize(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select()
      .from(identityProvider)
      .where(start.after ? gt(identityProvider.id, start.after) : undefined)
      .orderBy(asc(identityProvider.id))
      .limit(limit + 1);
    return c.json(
      pageOf(rows, limit, (row) =>
        toIdentityProvider(parseProviderRow(row), publicUrl),
      ),
      200,
    );
  });

  app.openapi(createIdentityProviderRoute, async (c) => {
    const auth = authorize(c, "admin");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    const preset = presets[request.preset];
    const derived = endpointFromFields(preset, request.fields);
    if (!derived.valid) {
      const { errors } = validationProblem("json", derived.error);
      return problem(c, "validation", { errors });
    }
    const { endpoint } = derived;
    const config: StoredOidcConfig = {
      issuer: endpoint.issuer,
      clientId: endpoint.clientId,
      clientSecret: sealClientSecret(secretKey, endpoint.clientSecret),
      scopes: request.scopes ?? preset.defaults.scopes,
      claims: ClaimMapping.parse({
        ...preset.defaults.claims,
        ...request.claims,
      }),
    };
    try {
      const created = await db.transaction(async (tx) => {
        const row = one(
          await tx
            .insert(identityProvider)
            .values({
              slug: request.slug,
              displayName: request.displayName,
              enabled: request.enabled,
              preset: preset.id,
              protocol: "oidc",
              config,
              emailTrust: request.emailTrust ?? preset.defaults.emailTrust,
              jit: request.jit,
            })
            .returning(),
        );
        await audit(tx, {
          action: "identity-provider-change",
          outcome: "success",
          userId: auth.caller.user.id,
          providerId: row.id,
          ip: clientInfo(c).ip,
          detail: { change: "create", slug: row.slug },
        });
        return parseProviderRow(row);
      });
      return c.json(toIdentityProvider(created, publicUrl), 201);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.identityProviderSlug)) {
        return problem(c, "slug-taken");
      }
      throw error;
    }
  });

  app.openapi(updateIdentityProviderRoute, async (c) => {
    const auth = authorize(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(identityProvider)
        .where(eq(identityProvider.id, id))
        .for("update");
      if (!row) return null;
      const current = parseProviderRow(row);
      const { issuer, clientId, clientSecret, scopes, claims } =
        change.config ?? {};
      const config: StoredOidcConfig = {
        issuer: issuer ?? current.config.issuer,
        clientId: clientId ?? current.config.clientId,
        scopes: scopes ?? current.config.scopes,
        clientSecret:
          clientSecret === undefined
            ? current.config.clientSecret
            : sealClientSecret(secretKey, clientSecret),
        claims: ClaimMapping.parse({ ...current.config.claims, ...claims }),
      };
      const saved = one(
        await tx
          .update(identityProvider)
          .set({
            displayName: change.displayName ?? current.displayName,
            enabled: change.enabled ?? current.enabled,
            emailTrust: change.emailTrust ?? current.emailTrust,
            jit: change.jit ?? current.jit,
            config,
          })
          .where(eq(identityProvider.id, id))
          .returning(),
      );
      await audit(tx, {
        action: "identity-provider-change",
        outcome: "success",
        userId: auth.caller.user.id,
        providerId: id,
        ip: clientInfo(c).ip,
        detail: {
          change: "update",
          slug: current.slug,
          fields: Object.keys(change),
          configFields: Object.keys(change.config ?? {}),
        },
      });
      return parseProviderRow(saved);
    });
    if (!updated) return problem(c, "not-found");
    return c.json(toIdentityProvider(updated, publicUrl), 200);
  });

  app.openapi(deleteIdentityProviderRoute, async (c) => {
    const auth = authorize(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const deleted = await db.transaction(async (tx) => {
      const [row] = await tx
        .delete(identityProvider)
        .where(eq(identityProvider.id, id))
        .returning({ slug: identityProvider.slug });
      if (!row) return false;
      await audit(tx, {
        action: "identity-provider-change",
        outcome: "success",
        userId: auth.caller.user.id,
        providerId: id,
        ip: clientInfo(c).ip,
        detail: { change: "delete", slug: row.slug },
      });
      return true;
    });
    if (!deleted) return problem(c, "not-found");
    return c.body(null, 204);
  });
}

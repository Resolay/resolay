import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ClaimMapping,
  canSignInWithout,
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  listIdentityProviderPresetsRoute,
  listIdentityProvidersRoute,
  updateIdentityProviderRoute,
} from "@resolay/schema";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import {
  applyPasswordSignIn,
  lastProviderDetail,
  lockPasswordSignIn,
  lockSignInPaths,
  membersCanSignIn,
  noProviderEnabled,
} from "../../auth/sign-in-paths.ts";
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
import {
  actor,
  identityProvider,
  uniqueConstraint,
  userIdentity,
} from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman, clientInfo } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem, validationProblem } from "../problem.ts";
import { urlAllowed } from "./webhooks.ts";

class SignInLockout extends Error {}

export function registerIdentityProviderRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, egressAllow }: AppDependencies,
): void {
  app.openapi(listIdentityProviderPresetsRoute, (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    return c.json(
      { data: Object.values(presets).map(toPresetDefinition) },
      200,
    );
  });

  app.openapi(listIdentityProvidersRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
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
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    const preset = presets[request.preset];
    const derived = endpointFromFields(preset, request.fields);
    if (!derived.valid) {
      const { errors } = validationProblem("json", derived.error);
      return problem(c, "validation", { errors });
    }
    const { endpoint } = derived;
    if (!(await urlAllowed(egressAllow, endpoint.issuer))) {
      return problem(c, "egress-blocked");
    }
    const config: StoredOidcConfig = {
      issuer: endpoint.issuer,
      clientId: endpoint.clientId,
      clientSecret: sealClientSecret(secretKey, endpoint.clientSecret),
      scopes: request.scopes ?? preset.defaults.scopes,
      claims: ClaimMapping.parse({
        ...preset.defaults.claims,
        ...request.claims,
      }),
      tokenEndpointAuthMethod:
        request.tokenEndpointAuthMethod ??
        preset.defaults.tokenEndpointAuthMethod,
    };
    const { passwordSignIn } = request;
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
          action: "identityProviderChange",
          outcome: "success",
          actorId: auth.user.id,
          userId: auth.user.id,
          providerId: row.id,
          client: clientInfo(c),
          detail: { change: "create", slug: row.slug },
        });
        if (passwordSignIn !== undefined) {
          const applied = await applyPasswordSignIn(tx, passwordSignIn, {
            userId: auth.user.id,
            client: clientInfo(c),
          });
          if (applied === "sign-in-lockout") throw new SignInLockout();
        }
        return parseProviderRow(row);
      });
      return c.json(toIdentityProvider(created, publicUrl), 201);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.identityProviderSlug)) {
        return problem(c, "slug-taken");
      }
      if (error instanceof SignInLockout) {
        return problem(c, "sign-in-lockout", { detail: noProviderEnabled });
      }
      throw error;
    }
  });

  app.openapi(updateIdentityProviderRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const newIssuer = change.config?.issuer;
    if (
      newIssuer !== undefined &&
      !(await urlAllowed(egressAllow, newIssuer))
    ) {
      return problem(c, "egress-blocked");
    }
    const updated = await db.transaction(async (tx) => {
      const passwordSignIn = await lockPasswordSignIn(tx);
      const [row] = await tx
        .select()
        .from(identityProvider)
        .where(eq(identityProvider.id, id))
        .for("update");
      if (!row) return "not-found" as const;
      const current = parseProviderRow(row);
      const disables = current.enabled && change.enabled === false;
      if (disables && !(await membersCanSignIn(tx, passwordSignIn, id))) {
        return "sign-in-lockout" as const;
      }
      const {
        issuer,
        clientId,
        clientSecret,
        scopes,
        claims,
        tokenEndpointAuthMethod,
      } = change.config ?? {};
      if (issuer !== undefined && issuer !== current.config.issuer) {
        const [linked] = await tx
          .select({ id: userIdentity.id })
          .from(userIdentity)
          .where(eq(userIdentity.providerId, id))
          .limit(1);
        if (linked) return "issuer-in-use" as const;
      }
      const config: StoredOidcConfig = {
        issuer: issuer ?? current.config.issuer,
        clientId: clientId ?? current.config.clientId,
        scopes: scopes ?? current.config.scopes,
        clientSecret:
          clientSecret === undefined
            ? current.config.clientSecret
            : sealClientSecret(secretKey, clientSecret),
        claims: ClaimMapping.parse({ ...current.config.claims, ...claims }),
        tokenEndpointAuthMethod:
          tokenEndpointAuthMethod ?? current.config.tokenEndpointAuthMethod,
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
        action: "identityProviderChange",
        outcome: "success",
        actorId: auth.user.id,
        userId: auth.user.id,
        providerId: id,
        client: clientInfo(c),
        detail: {
          change: "update",
          slug: current.slug,
          fields: Object.keys(change),
          configFields: Object.keys(change.config ?? {}),
        },
      });
      return parseProviderRow(saved);
    });
    if (updated === "not-found") return problem(c, "not-found");
    if (updated === "sign-in-lockout") {
      return problem(c, "sign-in-lockout", {
        detail: lastProviderDetail("Disabling"),
      });
    }
    if (updated === "issuer-in-use") {
      return problem(c, "identity-provider-in-use", {
        detail:
          "Identities are linked to this provider, and their subjects belong to its current issuer. Add a new provider for the new issuer instead.",
      });
    }
    return c.json(toIdentityProvider(updated, publicUrl), 200);
  });

  app.openapi(deleteIdentityProviderRoute, async (c) => {
    const auth = authorizeHuman(c, "admin");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const outcome = await db.transaction(async (tx) => {
      const passwordSignIn = await lockPasswordSignIn(tx);
      const [row] = await tx
        .select({
          slug: identityProvider.slug,
          enabled: identityProvider.enabled,
        })
        .from(identityProvider)
        .where(eq(identityProvider.id, id))
        .for("update");
      if (!row) return { kind: "not-found" } as const;
      if (row.enabled && !(await membersCanSignIn(tx, passwordSignIn, id))) {
        return { kind: "sign-in-lockout" } as const;
      }
      const linkedUsers = await tx
        .selectDistinct({ id: userIdentity.userId })
        .from(userIdentity)
        .innerJoin(actor, eq(actor.id, userIdentity.userId))
        .where(
          and(eq(userIdentity.providerId, id), isNull(actor.deactivatedAt)),
        );
      const paths = await lockSignInPaths(
        tx,
        linkedUsers.map((user) => user.id),
      );
      const stranded = [...paths.values()].filter(
        (account) =>
          !canSignInWithout(
            account,
            passwordSignIn,
            (ref) => ref.providerId === id,
          ),
      ).length;
      if (stranded > 0) return { kind: "stranding", stranded } as const;
      await tx.delete(identityProvider).where(eq(identityProvider.id, id));
      await audit(tx, {
        action: "identityProviderChange",
        outcome: "success",
        actorId: auth.user.id,
        userId: auth.user.id,
        providerId: id,
        client: clientInfo(c),
        detail: { change: "delete", slug: row.slug },
      });
      return { kind: "deleted" } as const;
    });
    switch (outcome.kind) {
      case "not-found":
        return problem(c, "not-found");
      case "stranding":
        return problem(c, "identity-provider-in-use", {
          detail: `Deleting this provider would leave ${outcome.stranded === 1 ? "1 person" : `${outcome.stranded} people`} with no way to sign in.`,
        });
      case "sign-in-lockout":
        return problem(c, "sign-in-lockout", {
          detail: lastProviderDetail("Deleting"),
        });
      case "deleted":
        return c.body(null, 204);
    }
  });
}

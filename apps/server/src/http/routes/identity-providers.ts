import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ClaimMapping,
  type CreateIdentityProvider,
  canSignInWithout,
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  type EmailTrust,
  isLoopbackHostname,
  listIdentityProviderPresetsRoute,
  listIdentityProvidersRoute,
  refreshIdentityProviderMetadataRoute,
  SamlAttributeMapping,
  type SamlSettings,
  type UpdateIdentityProvider,
  updateIdentityProviderRoute,
  type ValidationIssue,
} from "@resolay/schema";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { audit } from "../../auth/audit.ts";
import {
  applyPasswordSignIn,
  lastProviderDetail,
  lockPasswordSignIn,
  lockSignInPaths,
  membersCanSignIn,
  noProviderEnabled,
  ownerNotLinked,
} from "../../auth/sign-in-paths.ts";
import {
  type OidcPreset,
  oidcEndpointOf,
  presetFieldValues,
  presets,
  type SamlPreset,
  toPresetDefinition,
} from "../../auth/sso/presets.ts";
import {
  type OidcProvider,
  parseProviderRow,
  type SamlProvider,
  type StoredOidcConfig,
  samlMetadataUrl,
  sealClientSecret,
  toIdentityProvider,
} from "../../auth/sso/providers.ts";
import {
  type IdpMetadata,
  metadataSourceOf,
  type Read,
  readIdpMetadata,
} from "../../auth/sso/saml-metadata.ts";
import { isUniqueViolation, one, type Transaction } from "../../db/client.ts";
import {
  actor,
  identityProvider,
  uniqueConstraint,
  userIdentity,
} from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeOwner,
  clientInfo,
  holdOwner,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem, validationProblem } from "../problem.ts";
import { urlAllowed } from "./webhooks.ts";

class SignInLockout extends Error {}

type SamlMetadata = Pick<SamlSettings, "idpMetadata"> & IdpMetadata;

type Refused =
  | { refused: "validation"; errors: ValidationIssue[] }
  | { refused: "saml-metadata-invalid"; detail: string };

const protocolName = { oidc: "an OpenID Connect", saml: "a SAML" } as const;

function fieldsOfOtherProtocol(
  sent: Record<string, unknown>,
  names: readonly string[],
  pointer: string,
  protocol: keyof typeof protocolName,
): ValidationIssue[] {
  return names
    .filter((name) => sent[name] !== undefined)
    .map((name) => ({
      in: "body" as const,
      pointer: `${pointer}/${name}`,
      detail: `${protocolName[protocol]} provider has no ${name}.`,
    }));
}

function claimTrustIssue(
  emailTrust: EmailTrust | undefined,
): ValidationIssue[] {
  return emailTrust === "claim"
    ? [
        {
          in: "body",
          pointer: "/emailTrust",
          detail:
            "SAML has no verified-email claim. Use always or never for a SAML provider.",
        },
      ]
    : [];
}

async function hasLinkedIdentities(
  tx: Transaction,
  providerId: string,
): Promise<boolean> {
  const [linked] = await tx
    .select({ id: userIdentity.id })
    .from(userIdentity)
    .where(eq(userIdentity.providerId, providerId))
    .limit(1);
  return linked !== undefined;
}

export function registerIdentityProviderRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, publicUrl, secretKey, egressAllow }: AppDependencies,
): void {
  const flowCookieCanBeSet =
    publicUrl.protocol === "https:" || isLoopbackHostname(publicUrl.hostname);

  const plainHttpIssue = (enabled: boolean): ValidationIssue[] =>
    enabled && !flowCookieCanBeSet
      ? [
          {
            in: "body",
            pointer: "/enabled",
            detail:
              "SAML sign-in needs an https public URL, because its flow cookie is Secure. Set RESOLAY_PUBLIC_URL to an https address, or keep the provider disabled.",
          },
        ]
      : [];

  const readSamlMetadata = async (
    idpMetadata: SamlSettings["idpMetadata"],
  ): Promise<Read<SamlMetadata>> => {
    const read = await readIdpMetadata(idpMetadata, egressAllow);
    return read.ok ? { ok: true, value: { idpMetadata, ...read.value } } : read;
  };

  const samlMetadataFrom = async (
    input: string,
    pointer: string,
  ): Promise<{ value: SamlMetadata } | Refused> => {
    const source = metadataSourceOf(input);
    if (!source.ok) {
      return { refused: "saml-metadata-invalid", detail: source.detail };
    }
    const read = await readSamlMetadata(source.value);
    if (read.ok) return { value: read.value };
    if ("xml" in source.value && read.limitsExceeded) {
      return {
        refused: "validation",
        errors: [{ in: "body", pointer, detail: read.detail }],
      };
    }
    return { refused: "saml-metadata-invalid", detail: read.detail };
  };

  const oidcConfigOf = (
    preset: OidcPreset,
    values: Record<string, string>,
    request: CreateIdentityProvider,
  ): { config: StoredOidcConfig; emailTrust: EmailTrust } | Refused => {
    const errors = fieldsOfOtherProtocol(
      request,
      ["attributes", "allowIdpInitiated"],
      "",
      "oidc",
    );
    if (errors.length > 0) return { refused: "validation", errors };
    const derived = oidcEndpointOf(preset, values);
    if (!derived.valid) {
      return {
        refused: "validation",
        errors: validationProblem("json", derived.error).errors,
      };
    }
    const { endpoint } = derived;
    return {
      emailTrust: request.emailTrust ?? preset.defaults.emailTrust,
      config: {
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
      },
    };
  };

  const samlConfigOf = async (
    preset: SamlPreset,
    values: Record<string, string>,
    request: CreateIdentityProvider,
  ): Promise<{ config: SamlSettings; emailTrust: EmailTrust } | Refused> => {
    const errors = [
      ...fieldsOfOtherProtocol(
        request,
        ["scopes", "claims", "tokenEndpointAuthMethod"],
        "",
        "saml",
      ),
      ...claimTrustIssue(request.emailTrust),
      ...plainHttpIssue(request.enabled),
    ];
    if (errors.length > 0) return { refused: "validation", errors };
    const metadata = await samlMetadataFrom(
      preset.toConfig(values).metadata,
      "/fields/metadata",
    );
    if ("refused" in metadata) return metadata;
    return {
      emailTrust: request.emailTrust ?? preset.defaults.emailTrust,
      config: {
        ...metadata.value,
        spEntityId: samlMetadataUrl(publicUrl, request.slug).href,
        attributes: SamlAttributeMapping.parse({
          ...preset.defaults.attributes,
          ...request.attributes,
        }),
        allowIdpInitiated:
          request.allowIdpInitiated ?? preset.defaults.allowIdpInitiated,
      },
    };
  };

  const oidcConfigChange = async (
    tx: Transaction,
    current: OidcProvider,
    change: UpdateIdentityProvider,
  ): Promise<StoredOidcConfig | "issuer-in-use" | Refused> => {
    const errors = fieldsOfOtherProtocol(
      change.config ?? {},
      ["metadata", "attributes", "allowIdpInitiated"],
      "/config",
      "oidc",
    );
    if (errors.length > 0) return { refused: "validation", errors };
    const {
      issuer,
      clientId,
      clientSecret,
      scopes,
      claims,
      tokenEndpointAuthMethod,
    } = change.config ?? {};
    if (
      issuer !== undefined &&
      issuer !== current.config.issuer &&
      (await hasLinkedIdentities(tx, current.id))
    ) {
      return "issuer-in-use";
    }
    return {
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
  };

  const withMetadata = async (
    tx: Transaction,
    current: SamlProvider,
    metadata: SamlMetadata | null,
  ): Promise<SamlSettings | "issuer-in-use"> => {
    if (!metadata) return current.config;
    if (
      metadata.idpEntityId !== current.config.idpEntityId &&
      (await hasLinkedIdentities(tx, current.id))
    ) {
      return "issuer-in-use";
    }
    return { ...current.config, ...metadata };
  };

  const samlConfigChange = async (
    tx: Transaction,
    current: SamlProvider,
    change: UpdateIdentityProvider,
    metadata: SamlMetadata | null,
  ): Promise<SamlSettings | "issuer-in-use" | Refused> => {
    const errors = [
      ...fieldsOfOtherProtocol(
        change.config ?? {},
        [
          "issuer",
          "clientId",
          "clientSecret",
          "scopes",
          "claims",
          "tokenEndpointAuthMethod",
        ],
        "/config",
        "saml",
      ),
      ...claimTrustIssue(change.emailTrust),
      ...plainHttpIssue(change.enabled ?? current.enabled),
    ];
    if (errors.length > 0) return { refused: "validation", errors };
    const config = await withMetadata(tx, current, metadata);
    if (config === "issuer-in-use") return config;
    return {
      ...config,
      attributes: SamlAttributeMapping.parse({
        ...config.attributes,
        ...change.config?.attributes,
      }),
      allowIdpInitiated:
        change.config?.allowIdpInitiated ?? config.allowIdpInitiated,
    };
  };

  const findById = async (id: string) => {
    const [row] = await db
      .select()
      .from(identityProvider)
      .where(eq(identityProvider.id, id));
    return row
      ? { ...parseProviderRow(row), metadataRevision: row.metadataRevision }
      : null;
  };

  const issuerInUse = (c: Parameters<typeof problem>[0]) =>
    problem(c, "identity-provider-in-use", {
      detail:
        "Identities are linked to this provider, and their subjects belong to its current issuer. Add a new provider for the new issuer instead.",
    });

  const metadataChanged = (c: Parameters<typeof problem>[0]) =>
    problem(c, "saml-metadata-changed", {
      detail:
        "The SAML metadata changed while this request was running. Try again.",
    });

  const nextMetadataRevision = sql`${identityProvider.metadataRevision} + 1`;

  app.openapi(listIdentityProviderPresetsRoute, (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    return c.json(
      { data: Object.values(presets).map(toPresetDefinition) },
      200,
    );
  });

  app.openapi(listIdentityProvidersRoute, async (c) => {
    const auth = authorizeOwner(c);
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
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    const preset = presets[request.preset];
    const fields = presetFieldValues(preset, request.fields);
    if (!fields.valid) {
      const { errors } = validationProblem("json", fields.error);
      return problem(c, "validation", { errors });
    }
    const derived =
      preset.protocol === "saml"
        ? await samlConfigOf(preset, fields.values, request)
        : oidcConfigOf(preset, fields.values, request);
    if ("refused" in derived) {
      return derived.refused === "validation"
        ? problem(c, "validation", { errors: derived.errors })
        : problem(c, "saml-metadata-invalid", { detail: derived.detail });
    }
    if (
      "issuer" in derived.config &&
      !(await urlAllowed(egressAllow, derived.config.issuer))
    ) {
      return problem(c, "egress-blocked");
    }
    const { passwordSignIn } = request;
    try {
      const created = await db.transaction(async (tx) => {
        const change =
          passwordSignIn === undefined
            ? null
            : { from: await lockPasswordSignIn(tx), to: passwordSignIn };
        await holdOwner(tx, auth.caller);
        const row = one(
          await tx
            .insert(identityProvider)
            .values({
              slug: request.slug,
              displayName: request.displayName,
              enabled: request.enabled,
              preset: preset.id,
              protocol: preset.protocol,
              config: derived.config,
              emailTrust: derived.emailTrust,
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
        if (change !== null) {
          const applied = await applyPasswordSignIn(tx, change, {
            userId: auth.user.id,
            client: clientInfo(c),
          });
          if (applied === "sign-in-lockout") {
            throw new SignInLockout(noProviderEnabled);
          }
          if (applied === "owner-not-linked") {
            throw new SignInLockout(ownerNotLinked);
          }
        }
        return parseProviderRow(row);
      });
      return c.json(toIdentityProvider(created, publicUrl), 201);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.identityProviderSlug)) {
        return problem(c, "slug-taken");
      }
      if (error instanceof SignInLockout) {
        return problem(c, "sign-in-lockout", { detail: error.message });
      }
      throw error;
    }
  });

  app.openapi(updateIdentityProviderRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    const before = await findById(id);
    const metadataInput = change.config?.metadata;
    const metadata =
      before?.protocol === "saml" && metadataInput !== undefined
        ? await samlMetadataFrom(metadataInput, "/config/metadata")
        : null;
    if (metadata && "refused" in metadata) {
      return metadata.refused === "validation"
        ? problem(c, "validation", { errors: metadata.errors })
        : problem(c, "saml-metadata-invalid", { detail: metadata.detail });
    }
    const newIssuer = change.config?.issuer;
    if (
      before?.protocol === "oidc" &&
      newIssuer !== undefined &&
      !(await urlAllowed(egressAllow, newIssuer))
    ) {
      return problem(c, "egress-blocked");
    }
    const updated = await db.transaction(async (tx) => {
      const passwordSignIn = await lockPasswordSignIn(tx);
      await holdOwner(tx, auth.caller);
      const [row] = await tx
        .select()
        .from(identityProvider)
        .where(eq(identityProvider.id, id))
        .for("update");
      if (!row) return "not-found" as const;
      if (metadata && row.metadataRevision !== before?.metadataRevision) {
        return "metadata-changed" as const;
      }
      const current = parseProviderRow(row);
      const disables = current.enabled && change.enabled === false;
      if (disables && !(await membersCanSignIn(tx, passwordSignIn, id))) {
        return "sign-in-lockout" as const;
      }
      const config =
        current.protocol === "saml"
          ? await samlConfigChange(tx, current, change, metadata?.value ?? null)
          : await oidcConfigChange(tx, current, change);
      if (config === "issuer-in-use" || "refused" in config) return config;
      const saved = one(
        await tx
          .update(identityProvider)
          .set({
            displayName: change.displayName ?? current.displayName,
            enabled: change.enabled ?? current.enabled,
            emailTrust: change.emailTrust ?? current.emailTrust,
            jit: change.jit ?? current.jit,
            config,
            metadataRevision: metadata ? nextMetadataRevision : undefined,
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
    if (updated === "issuer-in-use") return issuerInUse(c);
    if (updated === "metadata-changed") return metadataChanged(c);
    if ("refused" in updated) {
      return updated.refused === "validation"
        ? problem(c, "validation", { errors: updated.errors })
        : problem(c, "saml-metadata-invalid", { detail: updated.detail });
    }
    return c.json(toIdentityProvider(updated, publicUrl), 200);
  });

  app.openapi(refreshIdentityProviderMetadataRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const before = await findById(id);
    if (!before) return problem(c, "not-found");
    if (before.protocol !== "saml") {
      return problem(c, "validation", {
        errors: [
          {
            in: "path",
            pointer: "/id",
            detail: "Only a SAML provider has metadata to refresh.",
          },
        ],
      });
    }
    const metadata = await readSamlMetadata(before.config.idpMetadata);
    if (!metadata.ok) {
      return problem(c, "saml-metadata-invalid", { detail: metadata.detail });
    }
    const refreshed = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(identityProvider)
        .where(eq(identityProvider.id, id))
        .for("update");
      await holdOwner(tx, auth.caller);
      if (!row) return "not-found" as const;
      const current = parseProviderRow(row);
      if (current.protocol !== "saml") return "not-found" as const;
      if (
        row.metadataRevision !== before.metadataRevision ||
        JSON.stringify(current.config.idpMetadata) !==
          JSON.stringify(before.config.idpMetadata)
      ) {
        return "metadata-changed" as const;
      }
      const config = await withMetadata(tx, current, metadata.value);
      if (config === "issuer-in-use") return config;
      const saved = one(
        await tx
          .update(identityProvider)
          .set({ config, metadataRevision: nextMetadataRevision })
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
        detail: { change: "refresh-metadata", slug: current.slug },
      });
      return parseProviderRow(saved);
    });
    if (refreshed === "not-found") return problem(c, "not-found");
    if (refreshed === "issuer-in-use") return issuerInUse(c);
    if (refreshed === "metadata-changed") return metadataChanged(c);
    return c.json(toIdentityProvider(refreshed, publicUrl), 200);
  });

  app.openapi(deleteIdentityProviderRoute, async (c) => {
    const auth = authorizeOwner(c);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const outcome = await db.transaction(async (tx) => {
      const passwordSignIn = await lockPasswordSignIn(tx);
      const [row] = await tx
        .select({
          id: identityProvider.id,
          slug: identityProvider.slug,
          enabled: identityProvider.enabled,
        })
        .from(identityProvider)
        .where(eq(identityProvider.id, id))
        .for("update");
      const linkedUsers = await tx
        .selectDistinct({ id: userIdentity.userId })
        .from(userIdentity)
        .innerJoin(actor, eq(actor.id, userIdentity.userId))
        .where(
          and(eq(userIdentity.providerId, id), isNull(actor.deactivatedAt)),
        );
      const linked = linkedUsers.map((user) => user.id);
      const paths = await lockSignInPaths(tx, [...linked, auth.user.id]);
      await holdOwner(tx, auth.caller);
      if (!linked.includes(auth.user.id)) paths.delete(auth.user.id);
      if (!row) return { kind: "not-found" } as const;
      if (row.enabled && !(await membersCanSignIn(tx, passwordSignIn, id))) {
        return { kind: "sign-in-lockout" } as const;
      }
      const stranded = [...paths.values()].filter(
        (account) =>
          !canSignInWithout(
            account,
            passwordSignIn,
            (ref) => ref.providerId === row.id,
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

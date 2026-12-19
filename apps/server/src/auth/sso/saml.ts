import { randomBytes } from "node:crypto";
import {
  type CacheProvider,
  generateServiceProviderMetadata,
  SAML,
  ValidateInResponseTo,
} from "@node-saml/node-saml";
import { Email, type SsoDenyReason } from "@resolay/schema";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../db/client.ts";
import { samlAssertion, samlRequest } from "../../db/schema.ts";
import { type SamlProvider, samlAcsUrl } from "./providers.ts";
import type { SsoClaims } from "./resolve.ts";
import { parseXml } from "./saml-metadata.ts";

export const samlFlowLifetimeSeconds = 10 * 60;
const flowLifetimeMs = samlFlowLifetimeSeconds * 1000;
const acceptedClockSkewMs = 60 * 1000;
const maxAssertionAgeMs = 5 * 60 * 1000;

const emailNameIdFormat =
  "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
const bearerMethod = "urn:oasis:names:tc:SAML:2.0:cm:bearer";

function requestStore(db: Database, providerId: string): CacheProvider {
  const pending = (requestId: string) =>
    and(
      eq(samlRequest.id, requestId),
      eq(samlRequest.providerId, providerId),
      gt(samlRequest.expiresAt, sql`now()`),
    );
  const issuedAt = (row: { expiresAt: Date } | undefined) =>
    row
      ? new Date(row.expiresAt.getTime() - flowLifetimeMs).toISOString()
      : null;
  return {
    async saveAsync(requestId, value) {
      await db.insert(samlRequest).values({
        id: requestId,
        providerId,
        expiresAt: sql`now() + make_interval(secs => ${samlFlowLifetimeSeconds})`,
      });
      return { value, createdAt: Date.now() };
    },
    async getAsync(requestId) {
      const [row] = await db
        .select({ expiresAt: samlRequest.expiresAt })
        .from(samlRequest)
        .where(pending(requestId));
      return issuedAt(row);
    },
    async removeAsync(requestId) {
      if (requestId === null) return null;
      await db
        .delete(samlRequest)
        .where(
          and(
            eq(samlRequest.id, requestId),
            eq(samlRequest.providerId, providerId),
          ),
        );
      return requestId;
    },
    async consumeAsync(requestId) {
      const [row] = await db
        .delete(samlRequest)
        .where(pending(requestId))
        .returning({ expiresAt: samlRequest.expiresAt });
      return issuedAt(row);
    },
    async saveIfAbsentAsync(assertionKey, _value, expiresAtMs) {
      const saved = await db
        .insert(samlAssertion)
        .values({
          providerId,
          assertionId: assertionKey,
          expiresAt: new Date(expiresAtMs),
        })
        .onConflictDoNothing()
        .returning({ assertionId: samlAssertion.assertionId });
      return saved.length > 0;
    },
  };
}

function serviceProvider(
  db: Database,
  provider: SamlProvider,
  acsUrl: URL,
  nextRequestId: string | null = null,
): SAML {
  const { config } = provider;
  return new SAML({
    idpCert: config.idpCerts,
    entryPoint: config.idpSsoUrl,
    idpIssuer: config.idpEntityId,
    issuer: config.spEntityId,
    audience: config.spEntityId,
    callbackUrl: acsUrl.href,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: true,
    acceptedClockSkewMs,
    maxAssertionAgeMs,
    validateInResponseTo: config.allowIdpInitiated
      ? ValidateInResponseTo.ifPresent
      : ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: flowLifetimeMs,
    rejectReplayedAssertions: true,
    cacheProvider: requestStore(db, provider.id),
    ...(nextRequestId === null
      ? {}
      : { generateUniqueId: () => nextRequestId }),
    identifierFormat: null,
    disableRequestedAuthnContext: true,
  });
}

export async function authnRequest(
  db: Database,
  provider: SamlProvider,
  publicUrl: URL,
): Promise<{ url: URL; requestId: string }> {
  const requestId = `_${randomBytes(16).toString("hex")}`;
  const saml = serviceProvider(
    db,
    provider,
    samlAcsUrl(publicUrl, provider.slug),
    requestId,
  );
  const url = await saml.getAuthorizeUrlAsync("", undefined, {});
  return { url: new URL(url), requestId };
}

export function serviceProviderMetadata(
  provider: SamlProvider,
  publicUrl: URL,
): string {
  return generateServiceProviderMetadata({
    issuer: provider.config.spEntityId,
    callbackUrl: samlAcsUrl(publicUrl, provider.slug).href,
    identifierFormat: emailNameIdFormat,
    wantAssertionsSigned: true,
  });
}

const VerifiedAssertion = z.object({
  Assertion: z.object({
    Subject: z
      .array(
        z.object({
          SubjectConfirmation: z
            .array(
              z.object({
                $: z.object({ Method: z.string().optional() }).optional(),
                SubjectConfirmationData: z
                  .array(
                    z.object({
                      $: z
                        .object({ Recipient: z.string().optional() })
                        .optional(),
                    }),
                  )
                  .optional(),
              }),
            )
            .optional(),
        }),
      )
      .optional(),
  }),
});

function deliveredTo(assertion: unknown, acsUrl: URL): boolean {
  const parsed = VerifiedAssertion.safeParse(assertion);
  if (!parsed.success) return false;
  const confirmations = (parsed.data.Assertion.Subject ?? []).flatMap(
    (subject) => subject.SubjectConfirmation ?? [],
  );
  const recipientsOf = (confirmation: (typeof confirmations)[number]) =>
    (confirmation.SubjectConfirmationData ?? []).map(
      (data) => data.$?.Recipient,
    );
  const bearerRecipients = confirmations
    .filter((confirmation) => confirmation.$?.Method === bearerMethod)
    .flatMap(recipientsOf);
  const named = confirmations
    .flatMap(recipientsOf)
    .filter((recipient) => recipient !== undefined);
  return (
    bearerRecipients.includes(acsUrl.href) &&
    named.every((recipient) => recipient === acsUrl.href)
  );
}

function firstText(value: unknown): string | null {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() !== "" ? first.trim() : null;
}

function emailOf(value: string | null): Email | null {
  const parsed = Email.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type SamlAnswer =
  | { ok: true; claims: SsoClaims; inResponseTo: string | null }
  | {
      ok: false;
      reason: Extract<
        SsoDenyReason,
        "response-refused" | "unsolicited-response"
      >;
      error: string;
    };

export async function claimsOfResponse(
  db: Database,
  provider: SamlProvider,
  publicUrl: URL,
  samlResponse: string,
): Promise<SamlAnswer> {
  const acsUrl = samlAcsUrl(publicUrl, provider.slug);
  const refused = (error: string): SamlAnswer => ({
    ok: false,
    reason: "response-refused",
    error,
  });
  const received = parseXml(
    Buffer.from(samlResponse, "base64").toString("utf8"),
  )?.documentElement;
  if (!received) return refused("The response is not well-formed XML.");

  let profile: Awaited<
    ReturnType<SAML["validatePostResponseAsync"]>
  >["profile"];
  try {
    const saml = serviceProvider(db, provider, acsUrl);
    ({ profile } = await saml.validatePostResponseAsync({
      SAMLResponse: samlResponse,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return !provider.config.allowIdpInitiated &&
      !received.hasAttribute("InResponseTo")
      ? { ok: false, reason: "unsolicited-response", error: message }
      : refused(message);
  }
  if (!profile) return refused("The response carries no assertion.");

  if (received.getAttribute("Destination") !== acsUrl.href) {
    return refused(
      `The response's Destination is ${received.getAttribute("Destination") ?? "missing"}, not ${acsUrl.href}.`,
    );
  }
  if (!deliveredTo(profile.getAssertion?.(), acsUrl)) {
    return refused(
      `The assertion has no bearer subject confirmation for ${acsUrl.href}, or names another Recipient.`,
    );
  }
  const subject = firstText(profile.nameID);
  if (subject === null) return refused("The assertion has no NameID.");

  const attributes = z
    .record(z.string(), z.unknown())
    .catch({})
    .parse(profile.attributes);
  const mapping = provider.config.attributes;
  const nameIdEmail =
    profile.nameIDFormat === emailNameIdFormat ? emailOf(subject) : null;
  return {
    ok: true,
    inResponseTo: firstText(profile.inResponseTo),
    claims: {
      subject,
      email: emailOf(firstText(attributes[mapping.email])) ?? nameIdEmail,
      emailVerified: false,
      name: firstText(attributes[mapping.name]),
      username: null,
      groups: [],
    },
  };
}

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
import { queryFailure } from "../../db/query-failure.ts";
import { samlAssertion, samlRequest } from "../../db/schema.ts";
import { type SamlProvider, samlAcsUrl } from "./providers.ts";
import type { SsoClaims } from "./resolve.ts";
import { parseXml, type XmlElement } from "./xml.ts";

export const samlFlowLifetimeSeconds = 10 * 60;
const flowLifetimeMs = samlFlowLifetimeSeconds * 1000;
const acceptedClockSkewMs = 60 * 1000;
const maxAssertionAgeMs = 5 * 60 * 1000;
const databaseClockGraceMs = acceptedClockSkewMs;

const emailNameIdFormat =
  "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
const persistentNameIdFormat =
  "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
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
          expiresAt: new Date(expiresAtMs + databaseClockGraceMs),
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
    identifierFormat: persistentNameIdFormat,
    wantAssertionsSigned: true,
  });
}

const ConfirmationData = z.object({
  Recipient: z.string().optional(),
  NotBefore: z.string().optional(),
  NotOnOrAfter: z.string().optional(),
  InResponseTo: z.string().optional(),
});
type ConfirmationData = z.infer<typeof ConfirmationData>;

const VerifiedSubject = z.object({
  NameID: z
    .array(
      z.object({
        _: z.string().optional(),
        $: z.object({ Format: z.string().optional() }).optional(),
      }),
    )
    .optional(),
  SubjectConfirmation: z
    .array(
      z.object({
        $: z.object({ Method: z.string().optional() }).optional(),
        SubjectConfirmationData: z
          .array(z.object({ $: ConfirmationData.optional() }))
          .optional(),
      }),
    )
    .optional(),
});
type VerifiedSubject = z.infer<typeof VerifiedSubject>;

const VerifiedAssertion = z.object({
  Assertion: z.object({ Subject: z.array(VerifiedSubject).optional() }),
});

function timely(data: ConfirmationData, nowMs: number): boolean {
  const notOnOrAfterMs = Date.parse(data.NotOnOrAfter ?? "");
  const notBeforeMs =
    data.NotBefore === undefined ? nowMs : Date.parse(data.NotBefore);
  return (
    nowMs < notOnOrAfterMs + acceptedClockSkewMs &&
    nowMs + acceptedClockSkewMs >= notBeforeMs
  );
}

function bearerConfirmationHolds(
  subject: VerifiedSubject,
  acsUrl: URL,
  inResponseTo: string | null,
  nowMs: number,
): boolean {
  const confirmations = subject.SubjectConfirmation ?? [];
  const dataOf = (confirmation: (typeof confirmations)[number]) =>
    (confirmation.SubjectConfirmationData ?? []).map((data) => data.$ ?? {});
  const confirmedForThisDelivery = confirmations
    .filter((confirmation) => confirmation.$?.Method === bearerMethod)
    .flatMap(dataOf)
    .some(
      (data) =>
        data.Recipient === acsUrl.href &&
        timely(data, nowMs) &&
        (data.InResponseTo ?? null) === inResponseTo,
    );
  const namesAnotherRecipient = confirmations
    .flatMap(dataOf)
    .some(
      (data) => data.Recipient !== undefined && data.Recipient !== acsUrl.href,
    );
  return confirmedForThisDelivery && !namesAnotherRecipient;
}

const acceptedSignatureAlgorithms: ReadonlySet<string> = new Set([
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
  "http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1",
]);

const acceptedDigestAlgorithms: ReadonlySet<string> = new Set([
  "http://www.w3.org/2001/04/xmlenc#sha256",
  "http://www.w3.org/2001/04/xmlenc#sha512",
]);

const signatureNamespace = "http://www.w3.org/2000/09/xmldsig#";
const assertionNamespace = "urn:oasis:names:tc:SAML:2.0:assertion";

const storedErrorMaxLength = 300;
const echoedValueMaxLength = 80;

function shortened(text: string, maxLength: number): string {
  const codePoints = Array.from(text);
  return codePoints.length > maxLength
    ? `${codePoints.slice(0, maxLength - 1).join("")}…`
    : text;
}

function withEchoedValuesShortened(libraryMessage: string): string {
  return libraryMessage.replace(/\S+/gu, (run) =>
    shortened(run, echoedValueMaxLength),
  );
}

function refusedAlgorithmIn(received: XmlElement): string | null {
  const firstRefused = (name: string, accepted: ReadonlySet<string>) =>
    Array.from(received.getElementsByTagNameNS(signatureNamespace, name))
      .map((method) => method.getAttribute("Algorithm") ?? "")
      .find((algorithm) => !accepted.has(algorithm));
  const named = (algorithm: string) =>
    shortened(algorithm, echoedValueMaxLength) || "(none)";
  const signature = firstRefused(
    "SignatureMethod",
    acceptedSignatureAlgorithms,
  );
  if (signature !== undefined) {
    return `The response uses the signature algorithm ${named(signature)}. Accepted are RSA-SHA256, RSA-SHA512 and RSA-PSS with SHA-256.`;
  }
  const digest = firstRefused("DigestMethod", acceptedDigestAlgorithms);
  return digest === undefined
    ? null
    : `The response uses the digest algorithm ${named(digest)}. Accepted are SHA-256 and SHA-512.`;
}

function exactText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function firstText(value: unknown): string | null {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() !== "" ? first.trim() : null;
}

function emailOf(value: string | null): Email | null {
  const parsed = Email.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function destinationForAudit(destination: string | null): string {
  if (!destination) return "missing";
  const url = URL.parse(destination);
  if (url?.protocol !== "https:" && url?.protocol !== "http:") return "invalid";
  return shortened(`${url.origin}${url.pathname}`, echoedValueMaxLength);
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
    error: shortened(error, storedErrorMaxLength),
  });
  const received = parseXml(
    Buffer.from(samlResponse, "base64").toString("utf8"),
  );
  if (!received) return refused("The response is not well-formed XML.");
  const refusedAlgorithm = refusedAlgorithmIn(received);
  if (refusedAlgorithm !== null) return refused(refusedAlgorithm);

  let profile: Awaited<
    ReturnType<SAML["validatePostResponseAsync"]>
  >["profile"];
  try {
    const saml = serviceProvider(db, provider, acsUrl);
    ({ profile } = await saml.validatePostResponseAsync({
      SAMLResponse: samlResponse,
    }));
  } catch (error) {
    const message = withEchoedValuesShortened(
      queryFailure(error, { frames: false }) ??
        (error instanceof Error ? error.message : String(error)),
    );
    return !provider.config.allowIdpInitiated &&
      !received.hasAttribute("InResponseTo")
      ? {
          ok: false,
          reason: "unsolicited-response",
          error: shortened(message, storedErrorMaxLength),
        }
      : refused(message);
  }
  if (!profile) return refused("The response carries no assertion.");

  const destination = received.getAttribute("Destination");
  if (destination !== acsUrl.href) {
    return refused(
      `The response's Destination is ${destinationForAudit(destination)}, not ${acsUrl.href}.`,
    );
  }
  const verified = VerifiedAssertion.safeParse(profile.getAssertion?.());
  if (!verified.success) {
    return refused("The verified assertion could not be read.");
  }
  const subjects = verified.data.Assertion.Subject ?? [];
  const [onlySubject] = subjects;
  if (subjects.length !== 1 || !onlySubject) {
    return refused(
      `The assertion has ${subjects.length} Subject elements. Exactly one is accepted.`,
    );
  }
  const assertion = parseXml(profile.getAssertionXml?.() ?? "");
  const authnStatements = Array.from(
    assertion?.getElementsByTagNameNS(assertionNamespace, "AuthnStatement") ??
      [],
  );
  if (
    !authnStatements.some((statement) => statement.parentNode === assertion)
  ) {
    return refused(
      "The assertion has no AuthnStatement. At least one is required.",
    );
  }
  const answersARequest = received.hasAttribute("InResponseTo");
  const inResponseTo = answersARequest ? exactText(profile.inResponseTo) : null;
  if (
    answersARequest &&
    inResponseTo !== received.getAttribute("InResponseTo")
  ) {
    return refused(
      "The response's InResponseTo is not the verified one of its assertion.",
    );
  }
  if (!bearerConfirmationHolds(onlySubject, acsUrl, inResponseTo, Date.now())) {
    return refused(
      `The assertion has no bearer subject confirmation that names ${acsUrl.href} as Recipient, is within its time window, and answers the same request as the response, or a confirmation names another Recipient.`,
    );
  }
  const nameIds = onlySubject.NameID ?? [];
  const subject = nameIds.length === 1 ? exactText(nameIds[0]?._) : null;
  if (subject === null) {
    return refused("The assertion's subject has no NameID, or more than one.");
  }
  const nameIdFormat = nameIds[0]?.$?.Format;

  const attributes = z
    .record(z.string(), z.unknown())
    .catch({})
    .parse(profile.attributes);
  const mapping = provider.config.attributes;
  const nameIdEmail =
    nameIdFormat === emailNameIdFormat ? emailOf(subject) : null;
  return {
    ok: true,
    inResponseTo,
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

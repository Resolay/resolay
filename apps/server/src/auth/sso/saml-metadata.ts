import { X509Certificate } from "node:crypto";
import {
  isLoopbackHostname,
  SamlIdpMetadata,
  type SamlMetadataSource,
  SamlMetadataUrl,
  type SamlSettings,
  samlMetadataMaxBytes,
} from "@resolay/schema";
import { checkedRequest } from "../../events/checked-request.ts";
import type { EgressAllowList } from "../../events/egress.ts";
import { parseXml, type XmlElement } from "./xml.ts";

export type IdpMetadata = Pick<
  SamlSettings,
  "idpEntityId" | "idpCerts" | "idpSsoUrl"
>;

export type Read<Value> =
  | { ok: true; value: Value }
  | { ok: false; detail: string; limitsExceeded?: true };

const refused = (detail: string) => ({ ok: false as const, detail });

const metadataNamespace = "urn:oasis:names:tc:SAML:2.0:metadata";
const signatureNamespace = "http://www.w3.org/2000/09/xmldsig#";
const redirectBinding = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
const fetchTimeoutMs = 5000;

function elements(
  parent: XmlElement,
  namespace: string,
  name: string,
): XmlElement[] {
  return Array.from(parent.getElementsByTagNameNS(namespace, name));
}

function isCertificate(base64: string): boolean {
  try {
    new X509Certificate(Buffer.from(base64, "base64"));
    return true;
  } catch {
    return false;
  }
}

function ssoUrlIsSafe(location: string): boolean {
  if (!URL.canParse(location)) return false;
  const url = new URL(location);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && isLoopbackHostname(url.hostname))
  );
}

export function parseIdpMetadata(xml: string): Read<IdpMetadata> {
  const root = parseXml(xml);
  if (!root) {
    return refused(
      "The metadata is not well-formed XML, or it has a document type declaration.",
    );
  }
  const entity =
    root.namespaceURI === metadataNamespace &&
    root.localName === "EntityDescriptor"
      ? root
      : null;
  const idpEntityId = entity?.getAttribute("entityID");
  if (!entity || !idpEntityId) {
    return refused(
      "The metadata's root is not an EntityDescriptor with an entityID.",
    );
  }
  const [idp] = elements(entity, metadataNamespace, "IDPSSODescriptor");
  if (!idp) return refused("The metadata has no IDPSSODescriptor.");

  const signingKeys = elements(idp, metadataNamespace, "KeyDescriptor").filter(
    (key) => (key.getAttribute("use") || "signing") === "signing",
  );
  const idpCerts = signingKeys.flatMap((key) =>
    elements(key, signatureNamespace, "X509Certificate").map((certificate) =>
      (certificate.textContent ?? "").replace(/\s+/g, ""),
    ),
  );
  if (idpCerts.length === 0) {
    return refused("The metadata needs at least one signing certificate.");
  }
  const idpSsoUrl = elements(idp, metadataNamespace, "SingleSignOnService")
    .find((service) => service.getAttribute("Binding") === redirectBinding)
    ?.getAttribute("Location");
  if (!idpSsoUrl) {
    return refused(
      "The metadata has no SingleSignOnService with the HTTP-Redirect binding.",
    );
  }
  if (!ssoUrlIsSafe(idpSsoUrl)) {
    return refused(
      "The metadata's single sign-on URL must use https. Plain http works only for localhost and 127.0.0.1.",
    );
  }
  const settings = SamlIdpMetadata.safeParse({
    idpEntityId,
    idpCerts,
    idpSsoUrl,
  });
  if (!settings.success) {
    return {
      ok: false,
      limitsExceeded: true,
      detail: settings.error.issues.map((issue) => issue.message).join(" "),
    };
  }
  if (!idpCerts.every(isCertificate)) {
    return refused(
      "Each signing certificate must be a valid X.509 certificate.",
    );
  }
  return {
    ok: true,
    value: { ...settings.data, idpCerts: [...new Set(idpCerts)] },
  };
}

export function metadataSourceOf(input: string): Read<SamlMetadataSource> {
  const value = input.trim();
  if (value.startsWith("<")) return { ok: true, value: { xml: value } };
  const url = SamlMetadataUrl.safeParse(value);
  return url.success
    ? { ok: true, value: { url: url.data } }
    : refused(
        "Enter the metadata URL, starting with https://, or paste the metadata XML.",
      );
}

const fetchFailures: Record<string, string> = {
  "egress-blocked":
    "The metadata URL is not an allowed destination. An address on a private network needs an entry in RESOLAY_EGRESS_ALLOW.",
  timeout: `The metadata URL did not answer within ${fetchTimeoutMs / 1000} seconds.`,
};

async function fetchMetadata(
  url: URL,
  allow: EgressAllowList,
): Promise<Read<string>> {
  const result = await checkedRequest(
    url,
    { method: "GET", headers: { accept: "*/*" }, body: "" },
    allow,
    {
      timeoutMs: fetchTimeoutMs,
      maxResponseBytes: samlMetadataMaxBytes,
      responseBody: "complete",
    },
  );
  if (result.kind === "failed") {
    return refused(
      fetchFailures[result.error] ??
        `The metadata URL could not be fetched: ${result.error}`,
    );
  }
  if (result.status !== 200) {
    return refused(
      `The metadata URL answered ${result.status}. Resolay follows no redirect.`,
    );
  }
  if (!result.readToEnd) {
    return refused(
      `The metadata is larger than ${samlMetadataMaxBytes / 1024} KB.`,
    );
  }
  return { ok: true, value: result.body.toString("utf8") };
}

export async function readIdpMetadata(
  source: SamlMetadataSource,
  allow: EgressAllowList,
): Promise<Read<IdpMetadata>> {
  if ("xml" in source) return parseIdpMetadata(source.xml);
  const fetched = await fetchMetadata(new URL(source.url), allow);
  return fetched.ok ? parseIdpMetadata(fetched.value) : fetched;
}

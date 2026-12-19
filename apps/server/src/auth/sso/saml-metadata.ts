import { X509Certificate } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  isLoopbackHostname,
  type SamlMetadataSource,
  SamlMetadataUrl,
  type SamlSettings,
  samlMetadataMaxBytes,
} from "@resolay/schema";
import { DOMParser } from "@xmldom/xmldom";
import {
  checkedLookup,
  destinationAllowed,
  type EgressAllowList,
  EgressBlockedError,
  hostOf,
} from "../../events/egress.ts";

export type IdpMetadata = Pick<
  SamlSettings,
  "idpEntityId" | "idpCerts" | "idpSsoUrl"
>;

export type Read<Value> =
  | { ok: true; value: Value }
  | { ok: false; detail: string };

const refused = (detail: string) => ({ ok: false as const, detail });

const metadataNamespace = "urn:oasis:names:tc:SAML:2.0:metadata";
const signatureNamespace = "http://www.w3.org/2000/09/xmldsig#";
const redirectBinding = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
const fetchTimeoutMs = 5000;

export function parseXml(xml: string): Document | null {
  if (/<!DOCTYPE/i.test(xml)) return null;
  let malformed = false;
  const flag = () => {
    malformed = true;
  };
  try {
    const document = new DOMParser({
      errorHandler: { warning: flag, error: flag, fatalError: flag },
    }).parseFromString(xml, "text/xml");
    return malformed || !document?.documentElement ? null : document;
  } catch {
    return null;
  }
}

function elements(parent: Element, namespace: string, name: string): Element[] {
  return Array.from(parent.getElementsByTagNameNS(namespace, name));
}

function certificateOf(base64: string): string | null {
  const der = base64.replace(/\s+/g, "");
  try {
    new X509Certificate(Buffer.from(der, "base64"));
    return der;
  } catch {
    return null;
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
  const document = parseXml(xml);
  if (!document) {
    return refused(
      "The metadata is not well-formed XML, or it has a document type declaration.",
    );
  }
  const root = document.documentElement;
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
  const certificates = signingKeys.flatMap((key) =>
    elements(key, signatureNamespace, "X509Certificate").map((certificate) =>
      certificateOf(certificate.textContent ?? ""),
    ),
  );
  const idpCerts = certificates.filter((der) => der !== null);
  if (idpCerts.length === 0 || idpCerts.length !== certificates.length) {
    return refused(
      "The metadata needs at least one signing certificate, and each must be a valid X.509 certificate.",
    );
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
  return {
    ok: true,
    value: { idpEntityId, idpCerts: [...new Set(idpCerts)], idpSsoUrl },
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

function fetchMetadata(
  url: URL,
  allow: EgressAllowList,
): Promise<Read<string>> {
  const blocked = refused(
    "The metadata URL is not an allowed destination. An address on a private network needs an entry in RESOLAY_EGRESS_ALLOW.",
  );
  const host = hostOf(url);
  if (isIP(host) !== 0 && !destinationAllowed(allow, host, host)) {
    return Promise.resolve(blocked);
  }
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const settle = (result: Read<string>) => {
      clearTimeout(deadline);
      request.destroy();
      resolve(result);
    };
    const request = transport.get(
      url,
      { lookup: checkedLookup(allow), headers: { accept: "*/*" } },
      (response) => {
        if (response.statusCode !== 200) {
          settle(
            refused(
              `The metadata URL answered ${response.statusCode}. Resolay follows no redirect.`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > samlMetadataMaxBytes) {
            settle(
              refused(
                `The metadata is larger than ${samlMetadataMaxBytes / 1024} KB.`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          settle({ ok: true, value: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    const deadline = setTimeout(
      () =>
        settle(
          refused(
            `The metadata URL did not answer within ${fetchTimeoutMs / 1000} seconds.`,
          ),
        ),
      fetchTimeoutMs,
    );
    request.on("error", (error) =>
      settle(
        error instanceof EgressBlockedError
          ? blocked
          : refused(`The metadata URL could not be fetched: ${error.message}`),
      ),
    );
  });
}

export async function readIdpMetadata(
  source: SamlMetadataSource,
  allow: EgressAllowList,
): Promise<Read<IdpMetadata>> {
  if ("xml" in source) return parseIdpMetadata(source.xml);
  const fetched = await fetchMetadata(new URL(source.url), allow);
  return fetched.ok ? parseIdpMetadata(fetched.value) : fetched;
}

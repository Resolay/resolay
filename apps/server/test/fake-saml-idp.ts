import {
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { SignedXml } from "xml-crypto";

const rsaSha256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
const sha256 = "http://www.w3.org/2001/04/xmlenc#sha256";
const exclusiveC14n = "http://www.w3.org/2001/10/xml-exc-c14n#";
const envelopedSignature =
  "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

export const emailNameIdFormat =
  "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
export const persistentNameIdFormat =
  "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...parts: Buffer[]) => der(0x30, ...parts);
const objectId = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const sha256WithRsa = sequence(
  objectId(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b),
  der(0x05),
);

function selfSignedCertificate(
  commonName: string,
  publicKey: KeyObject,
  privateKey: KeyObject,
): string {
  const name = sequence(
    der(
      0x31,
      sequence(objectId(0x55, 0x04, 0x03), der(0x0c, Buffer.from(commonName))),
    ),
  );
  const utcTime = (value: string) => der(0x17, Buffer.from(value));
  const toBeSigned = sequence(
    der(0x02, randomBytes(8).fill(0x01, 0, 1)),
    sha256WithRsa,
    name,
    sequence(utcTime("250101000000Z"), utcTime("450101000000Z")),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = sign("sha256", toBeSigned, privateKey);
  return sequence(
    toBeSigned,
    sha256WithRsa,
    der(0x03, Buffer.from([0]), signature),
  ).toString("base64");
}

export type SigningKey = { privateKeyPem: string; certificate: string };

export function signingKey(commonName = "idp.example.test"): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    privateKeyPem: privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string,
    certificate: selfSignedCertificate(commonName, publicKey, privateKey),
  };
}

export type ResponseParts = {
  inResponseTo: string | null;
  nameId: string | null;
  nameIdFormat?: string;
  attributes?: Record<string, string>;
  destination?: string | null;
  recipient?: string | null;
  audience?: string;
  issuer?: string;
  issuedAt?: Date;
  notBefore?: Date;
  notOnOrAfter?: Date;
  signed?: { response: boolean; assertion: boolean };
  signedWith?: SigningKey;
  signedUsing?: SigningAlgorithms;
  assertionId?: string | null;
  subjectConfirmations?: string;
  extraSubject?: string;
  omitAuthnStatement?: boolean;
};

export type SigningAlgorithms = { signature: string; digest: string };

export const sha256Algorithms: SigningAlgorithms = {
  signature: rsaSha256,
  digest: sha256,
};

export const sha1Algorithms: SigningAlgorithms = {
  signature: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
  digest: "http://www.w3.org/2000/09/xmldsig#sha1",
};

export function subjectConfirmation(
  method: "bearer" | "holder-of-key",
  data: Record<string, string>,
): string {
  const attributes = Object.entries(data)
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join("");
  return `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:${method}"><saml:SubjectConfirmationData${attributes}/></saml:SubjectConfirmation>`;
}

export type FakeSamlIdp = {
  entityId: string;
  ssoUrl: string;
  key: SigningKey;
  metadata(key?: SigningKey): string;
  response(parts: ResponseParts): string;
  responseXml(parts: ResponseParts): string;
  signRoot(xml: string): string;
};

function newId(): string {
  return `_${randomBytes(16).toString("hex")}`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");
}

function signElement(
  xml: string,
  xpath: string,
  key: SigningKey,
  algorithms: SigningAlgorithms,
): string {
  const signature = new SignedXml({
    privateKey: key.privateKeyPem,
    signatureAlgorithm: algorithms.signature,
    canonicalizationAlgorithm: exclusiveC14n,
  });
  signature.addReference({
    xpath,
    transforms: [envelopedSignature, exclusiveC14n],
    digestAlgorithm: algorithms.digest,
  });
  signature.computeSignature(xml, {
    location: {
      reference: `${xpath}/*[local-name()='Issuer']`,
      action: "after",
    },
  });
  return signature.getSignedXml();
}

export function encoded(xml: string): string {
  return Buffer.from(xml, "utf8").toString("base64");
}

export function fakeSamlIdp(
  sp: { acsUrl: string; entityId: string },
  entityId = "https://idp.example.test/saml",
): FakeSamlIdp {
  const key = signingKey();
  const ssoUrl = "https://idp.example.test/saml/sso";

  const responseXml = (parts: ResponseParts): string => {
    const now = Date.now();
    const issuedAt = (parts.issuedAt ?? new Date(now)).toISOString();
    const notBefore = (parts.notBefore ?? new Date(now - 30_000)).toISOString();
    const notOnOrAfter = (
      parts.notOnOrAfter ?? new Date(now + 120_000)
    ).toISOString();
    const issuer = escapeXml(parts.issuer ?? entityId);
    const responseId = newId();
    const assertionId =
      parts.assertionId === undefined ? newId() : parts.assertionId;
    const destination =
      parts.destination === undefined ? sp.acsUrl : parts.destination;
    const recipient =
      parts.recipient === undefined ? sp.acsUrl : parts.recipient;
    const answers =
      parts.inResponseTo === null
        ? ""
        : ` InResponseTo="${escapeXml(parts.inResponseTo)}"`;
    const attributes = Object.entries(parts.attributes ?? {})
      .map(
        ([name, value]) =>
          `<saml:Attribute Name="${escapeXml(name)}"><saml:AttributeValue>${escapeXml(value)}</saml:AttributeValue></saml:Attribute>`,
      )
      .join("");
    const xml = [
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${responseId}" Version="2.0" IssueInstant="${issuedAt}"${destination === null ? "" : ` Destination="${escapeXml(destination)}"`}${answers}>`,
      `<saml:Issuer>${issuer}</saml:Issuer>`,
      `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`,
      `<saml:Assertion${assertionId === null ? "" : ` ID="${assertionId}"`} Version="2.0" IssueInstant="${issuedAt}">`,
      `<saml:Issuer>${issuer}</saml:Issuer>`,
      `<saml:Subject>${parts.nameId === null ? "" : `<saml:NameID Format="${parts.nameIdFormat ?? emailNameIdFormat}">${escapeXml(parts.nameId)}</saml:NameID>`}`,
      `${parts.subjectConfirmations ?? `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${notOnOrAfter}"${recipient === null ? "" : ` Recipient="${escapeXml(recipient)}"`}${answers}/></saml:SubjectConfirmation>`}</saml:Subject>${parts.extraSubject ?? ""}`,
      `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}"><saml:AudienceRestriction><saml:Audience>${escapeXml(parts.audience ?? sp.entityId)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`,
      parts.omitAuthnStatement
        ? ""
        : `<saml:AuthnStatement AuthnInstant="${issuedAt}" SessionIndex="${newId()}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`,
      attributes === ""
        ? ""
        : `<saml:AttributeStatement>${attributes}</saml:AttributeStatement>`,
      `</saml:Assertion>`,
      `</samlp:Response>`,
    ].join("");
    const signed = parts.signed ?? { response: true, assertion: true };
    const signer = parts.signedWith ?? key;
    const algorithms = parts.signedUsing ?? sha256Algorithms;
    const withAssertion = signed.assertion
      ? signElement(
          xml,
          assertionId === null
            ? "//*[local-name()='Assertion']"
            : `//*[@ID='${assertionId}']`,
          signer,
          algorithms,
        )
      : xml;
    return signed.response
      ? signElement(
          withAssertion,
          `//*[@ID='${responseId}']`,
          signer,
          algorithms,
        )
      : withAssertion;
  };

  return {
    entityId,
    ssoUrl,
    key,
    metadata: (current = key) =>
      [
        `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${entityId}">`,
        `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">`,
        `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${current.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`,
        `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${ssoUrl}/post"/>`,
        `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${ssoUrl}"/>`,
        `</md:IDPSSODescriptor>`,
        `</md:EntityDescriptor>`,
      ].join(""),
    responseXml,
    response: (parts) => encoded(responseXml(parts)),
    signRoot: (xml) =>
      signElement(
        xml,
        `//*[@ID='${/^<samlp:Response [^>]* ID="([^"]+)"/.exec(xml)?.[1]}']`,
        key,
        sha256Algorithms,
      ),
  };
}

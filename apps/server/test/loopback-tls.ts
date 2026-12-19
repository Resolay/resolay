import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { onTestFinished } from "vitest";

const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgpiVT5uGQAslFuFJB
R1E8o3bJZZQF5aY0menOxBuSqT2hRANCAAStRZgwKsp3lwSOItyxlTEwvMTOHdKr
cAQTVw5U2Wv9vgiXnGSTZgKsPuHo22QXDnHJszit2fyej41cQnpkJ+Wa
-----END PRIVATE KEY-----
`;

const cert = `-----BEGIN CERTIFICATE-----
MIIBYTCCAQigAwIBAgIUJj22nhd5GJRUAa35YLVGyRHHJh4wCgYIKoZIzj0EAwIw
IDEeMBwGA1UEAwwVUmVzb2xheSBsb29wYmFjayB0ZXN0MCAXDTIwMDEwMTAwMDAw
MFoYDzIxMjAwMTAxMDAwMDAwWjAgMR4wHAYDVQQDDBVSZXNvbGF5IGxvb3BiYWNr
IHRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAStRZgwKsp3lwSOItyxlTEw
vMTOHdKrcAQTVw5U2Wv9vgiXnGSTZgKsPuHo22QXDnHJszit2fyej41cQnpkJ+Wa
ox4wHDAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZIzj0EAwIDRwAw
RAIgJU9eXoh6gpQyA8aCrmF1GTg7Jlj0YnSLdfztg1BdW6wCIDO9j+gLdRYbq+2n
7sh7vZsZSIBDEXFMdARPVQzEWNQA
-----END CERTIFICATE-----
`;

export const loopbackTls = { key, cert };

export function trustLoopbackCertificate() {
  const original = getCACertificates("default");
  setDefaultCACertificates([...original, cert]);
  onTestFinished(() => setDefaultCACertificates(original));
  return loopbackTls;
}

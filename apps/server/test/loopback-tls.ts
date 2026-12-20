import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { onTestFinished } from "vitest";

import { loopbackTls } from "./loopback-certificate.ts";

export { loopbackTls };

export function trustLoopbackCertificate() {
  const original = getCACertificates("default");
  setDefaultCACertificates([...original, loopbackTls.cert]);
  onTestFinished(() => setDefaultCACertificates(original));
  return loopbackTls;
}

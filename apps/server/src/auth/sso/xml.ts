import { createRequire } from "node:module";

export type XmlElement = {
  namespaceURI: string | null;
  localName: string;
  textContent: string | null;
  parentNode: unknown;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getElementsByTagNameNS(
    namespace: string,
    localName: string,
  ): ArrayLike<XmlElement>;
};

type XmlParser = new (options: {
  errorHandler: Record<"warning" | "error" | "fatalError", () => void>;
}) => {
  parseFromString(
    xml: string,
    mimeType: "text/xml",
  ): { documentElement: XmlElement | null } | undefined;
};

const xmldomWithoutItsBrowserTypings = createRequire(import.meta.url)(
  "@xmldom/xmldom",
) as { DOMParser: XmlParser };

export function parseXml(xml: string): XmlElement | null {
  if (/<!DOCTYPE/i.test(xml)) return null;
  let malformed = false;
  const flag = () => {
    malformed = true;
  };
  try {
    const root = new xmldomWithoutItsBrowserTypings.DOMParser({
      errorHandler: { warning: flag, error: flag, fatalError: flag },
    }).parseFromString(xml, "text/xml")?.documentElement;
    return malformed || !root ? null : root;
  } catch {
    return null;
  }
}

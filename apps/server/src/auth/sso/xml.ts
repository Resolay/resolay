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
  const refuse = () => {
    throw new Error("The XML is not well-formed.");
  };
  try {
    const root = new xmldomWithoutItsBrowserTypings.DOMParser({
      errorHandler: { warning: refuse, error: refuse, fatalError: refuse },
    }).parseFromString(xml, "text/xml")?.documentElement;
    return root ?? null;
  } catch {
    return null;
  }
}

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const oasdiffVersion = "1.46.0";

const oasdiffArchives: Record<string, { name: string; sha256: string }> = {
  "linux-x64": {
    name: "linux_amd64",
    sha256: "f426537c8798109d096d2b72e63b02bfcc1de03f3b732c215032b872f76b39c9",
  },
  "linux-arm64": {
    name: "linux_arm64",
    sha256: "10b4eaab5e1f43021a9963b9087710b0603c430cb14b24c5897568cffce275a9",
  },
  "darwin-x64": {
    name: "darwin_all",
    sha256: "a3e21a4d715f4b53ab2cef7cc5c8ec3da5916eefb60c318bf34a829ec0ab05ec",
  },
  "darwin-arm64": {
    name: "darwin_all",
    sha256: "a3e21a4d715f4b53ab2cef7cc5c8ec3da5916eefb60c318bf34a829ec0ab05ec",
  },
};

const breakingChangesOasdiffRanksAsInformation = [
  "optional-response-header-removed",
  "response-header-type-compatible",
  "response-media-type-name-specialized",
  "response-optional-property-removed",
  "response-optional-property-became-write-only",
  "response-property-enum-value-removed",
  "response-mediatype-enum-value-removed",
  "response-non-success-status-removed",
  "response-property-one-of-removed",
  "response-body-one-of-removed",
  "response-property-any-of-removed",
  "response-body-any-of-removed",
];

const additiveChangesOasdiffRanksAsError = [
  "response-property-enum-value-added",
  "response-mediatype-enum-value-added",
];

const responseUnionAdditionFindings = new Set([
  "response-property-one-of-added",
  "response-body-one-of-added",
  "response-property-any-of-added",
  "response-body-any-of-added",
]);

const compatibleWhereNoRequestInputIsRefused =
  "request-body-wrapped-in-one-of-original-preserved";

const oasdiffSeverityLevels = [
  ...breakingChangesOasdiffRanksAsInformation.map((id) => `${id} err`),
  ...additiveChangesOasdiffRanksAsError.map((id) => `${id} info`),
]
  .map((line) => `${line}\n`)
  .join("");

const oasdiffWarningLevel = 2;

const repository = fileURLToPath(new URL("..", import.meta.url));
const openApiFile = "packages/schema/openapi.json";
const mcpToolsFile = "packages/mcp/tools.json";
const acknowledgedFile = "packages/schema/api-breaking-acknowledged.json";

export type Finding = { file: string; id: string; at: string; text: string };

export type Acknowledgement = Finding & { baseTag: string; reason: string };

type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonical(value: Json | undefined): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function same(a: Json | undefined, b: Json | undefined): boolean {
  return canonical(a) === canonical(b);
}

function oasdiffOnPath(): string | undefined {
  const { status, stdout } = spawnSync("oasdiff", ["--version"], {
    encoding: "utf8",
  });
  return status === 0 && stdout.trim().split(/\s+/).at(-1) === oasdiffVersion
    ? "oasdiff"
    : undefined;
}

function sha256Of(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function pinnedOasdiffExtractedInto(directory: string): string {
  const archive = oasdiffArchives[`${process.platform}-${process.arch}`];
  if (archive === undefined) {
    throw new Error(
      `No pinned oasdiff ${oasdiffVersion} for ${process.platform}-${process.arch}. Put oasdiff ${oasdiffVersion} on PATH.`,
    );
  }
  const cache = join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "resolay",
  );
  const cached = join(
    cache,
    `oasdiff_${oasdiffVersion}_${archive.name}.tar.gz`,
  );
  const verified = join(directory, "oasdiff.tar.gz");
  if (existsSync(cached)) copyFileSync(cached, verified);
  if (!existsSync(verified) || sha256Of(verified) !== archive.sha256) {
    execFileSync(
      "curl",
      [
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--retry",
        "3",
        "--output",
        verified,
        `https://github.com/oasdiff/oasdiff/releases/download/v${oasdiffVersion}/oasdiff_${oasdiffVersion}_${archive.name}.tar.gz`,
      ],
      { stdio: "inherit" },
    );
    const sha256 = sha256Of(verified);
    if (sha256 !== archive.sha256) {
      throw new Error(
        `The downloaded oasdiff archive has SHA-256 ${sha256}, not the pinned ${archive.sha256}.`,
      );
    }
    mkdirSync(cache, { recursive: true });
    copyFileSync(verified, `${cached}.${process.pid}`);
    renameSync(`${cached}.${process.pid}`, cached);
  }
  execFileSync("tar", ["-xzf", verified, "-C", directory, "oasdiff"]);
  return join(directory, "oasdiff");
}

export function oasdiffIn(directory: string): string {
  return (
    (process.env.CI === "true" ? undefined : oasdiffOnPath()) ??
    pinnedOasdiffExtractedInto(directory)
  );
}

const annotationKeywords = new Set([
  "$schema",
  "title",
  "description",
  "default",
  "example",
  "examples",
  "deprecated",
]);

function isAnnotation(keyword: string): boolean {
  return annotationKeywords.has(keyword) || keyword.startsWith("x-");
}

const componentSchemaReference = /^#\/components\/schemas\/([^/]+)$/;

function componentSchemasOf(document: Json): JsonObject {
  const components = isObject(document) ? document.components : undefined;
  const schemas = isObject(components) ? components.schemas : undefined;
  return isObject(schemas) ? schemas : {};
}

function referenceWrapperInline(
  members: Json[],
  componentSchemas: JsonObject,
): JsonObject | undefined {
  if (members.length !== 2) return undefined;
  const reference = members.find(
    (member): member is JsonObject =>
      isObject(member) &&
      typeof member.$ref === "string" &&
      Object.keys(member).length === 1,
  );
  const wrapper = members.find(
    (member): member is JsonObject => isObject(member) && member !== reference,
  );
  if (reference === undefined || wrapper === undefined) return undefined;
  const keywords = Object.keys(wrapper);
  if (keywords.every(isAnnotation)) {
    return { ...reference, ...wrapper };
  }
  const [, name] = componentSchemaReference.exec(String(reference.$ref)) ?? [];
  const named =
    name !== undefined && Object.hasOwn(componentSchemas, name)
      ? componentSchemas[name]
      : undefined;
  return isObject(named) &&
    keywords.every((key) => key === "type" || isAnnotation(key))
    ? { ...named, ...wrapper }
    : undefined;
}

function withReferenceWrappersInline(
  value: Json,
  componentSchemas: JsonObject,
): Json {
  if (Array.isArray(value)) {
    return value.map((member) =>
      withReferenceWrappersInline(member, componentSchemas),
    );
  }
  if (!isObject(value)) return value;
  const { allOf, ...rest } = value;
  const inline = Array.isArray(allOf)
    ? referenceWrapperInline(allOf, componentSchemas)
    : undefined;
  return Object.fromEntries(
    Object.entries(inline === undefined ? value : { ...rest, ...inline }).map(
      ([key, member]) => [
        key,
        withReferenceWrappersInline(member, componentSchemas),
      ],
    ),
  );
}

function isOpenObjectWithProperties(
  schema: Json | undefined,
): schema is JsonObject & { properties: JsonObject; required?: string[] } {
  return (
    isObject(schema) &&
    schema.type === "object" &&
    isObject(schema.properties) &&
    (schema.required === undefined ||
      (Array.isArray(schema.required) &&
        schema.required.every((name) => typeof name === "string"))) &&
    Object.keys(schema).every(
      (key) =>
        key === "type" ||
        key === "properties" ||
        key === "required" ||
        isAnnotation(key),
    )
  );
}

function withObjectExtensionsInline(document: Json): Json {
  if (!isObject(document) || !isObject(document.components)) return document;
  const schemas = componentSchemasOf(document);
  function inline(schema: Json, ancestors: string[]): Json {
    if (!isObject(schema)) return schema;
    const { allOf, ...annotations } = schema;
    if (
      !Array.isArray(allOf) ||
      allOf.length !== 2 ||
      !Object.keys(annotations).every(isAnnotation)
    ) {
      return schema;
    }
    const [reference, extension] = allOf;
    if (
      !isObject(reference) ||
      typeof reference.$ref !== "string" ||
      Object.keys(reference).length !== 1 ||
      !isOpenObjectWithProperties(extension)
    ) {
      return schema;
    }
    const [, name] = componentSchemaReference.exec(reference.$ref) ?? [];
    const parentSchema =
      name !== undefined && Object.hasOwn(schemas, name)
        ? schemas[name]
        : undefined;
    if (
      name === undefined ||
      parentSchema === undefined ||
      ancestors.includes(name)
    ) {
      return schema;
    }
    const parent = inline(parentSchema, [...ancestors, name]);
    if (!isOpenObjectWithProperties(parent)) return schema;
    const properties = { ...parent.properties, ...extension.properties };
    for (const [key, property] of Object.entries(extension.properties)) {
      if (!Object.hasOwn(parent.properties, key)) continue;
      const inherited = parent.properties[key] ?? null;
      const merged = withIntersectionMerged({ allOf: [inherited, property] });
      if (merged.allOf !== undefined) return schema;
      properties[key] = merged;
    }
    const required = [
      ...new Set([...(parent.required ?? []), ...(extension.required ?? [])]),
    ];
    return {
      ...parent,
      ...extension,
      ...annotations,
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  return {
    ...document,
    components: {
      ...document.components,
      schemas: Object.fromEntries(
        Object.entries(schemas).map(([name, schema]) => [
          name,
          inline(schema, [name]),
        ]),
      ),
    },
  };
}

function withOmittedItemsExplicit(_key: string, value: Json): Json {
  return isObject(value) && typesOf(value)?.includes("array")
    ? { items: {}, ...value }
    : value;
}

const keywordsHoldingAlternatives = new Set(["oneOf", "anyOf", "allOf"]);

function identityAmong(
  keyword: string,
  parent: JsonObject,
  member: Json,
): string | undefined {
  if (!isObject(member)) return undefined;
  if (keyword === "parameters") {
    return typeof member.in === "string" && typeof member.name === "string"
      ? canonical([member.in, member.name])
      : undefined;
  }
  if (!keywordsHoldingAlternatives.has(keyword)) return undefined;
  if (typeof member.$ref === "string") return canonical([member.$ref]);
  const tagName = isObject(parent.discriminator)
    ? parent.discriminator.propertyName
    : undefined;
  const tag =
    typeof tagName === "string" && isObject(member.properties)
      ? member.properties[tagName]
      : undefined;
  if (!isObject(tag)) return undefined;
  if (Object.hasOwn(tag, "const")) return canonical({ tag: tag.const ?? null });
  return Array.isArray(tag.enum) && tag.enum.length === 1
    ? canonical({ tag: tag.enum[0] ?? null })
    : undefined;
}

function counterpartIn(
  keyword: string,
  baseParent: JsonObject,
  headParent: JsonObject | undefined,
  member: Json,
): Json | undefined {
  const headMembers = headParent?.[keyword];
  const identity = identityAmong(keyword, baseParent, member);
  if (
    identity === undefined ||
    headParent === undefined ||
    !Array.isArray(headMembers)
  ) {
    return undefined;
  }
  const matches = headMembers.filter(
    (headMember) => identityAmong(keyword, headParent, headMember) === identity,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

type MatchVariantTags = (
  base: Json[],
  head: Json[],
  discriminator: Json | undefined,
) => ReturnType<typeof matchByResponseTag>;

function counterpartsIn(
  keyword: string,
  base: JsonObject,
  head: JsonObject | undefined,
  members: Json[],
  matchTags: MatchVariantTags,
): (Json | undefined)[] {
  const headMembers = head?.[keyword];
  if (
    (keyword === "oneOf" || keyword === "anyOf") &&
    Array.isArray(headMembers)
  ) {
    const tagged = matchTags(members, headMembers, base.discriminator);
    if (tagged !== undefined) {
      return tagged.indices.map((index) => headMembers[index]);
    }
  }
  const counterparts = members.map((member) =>
    counterpartIn(keyword, base, head, member),
  );
  if (keyword === "allOf" && Array.isArray(headMembers)) {
    const matched = new Set(
      counterparts.filter((member) => member !== undefined),
    );
    const unmatched = headMembers.filter((member) => !matched.has(member));
    if (
      matched.size > 0 &&
      matched.size === members.length - 1 &&
      unmatched.length === 1
    ) {
      const index = counterparts.indexOf(undefined);
      const before = members[index];
      const [after] = unmatched;
      if (
        isObject(before) &&
        isObject(after) &&
        before.$ref === undefined &&
        after.$ref === undefined
      ) {
        counterparts[index] = after;
      }
    }
  }
  return counterparts;
}

function withoutDeprecatedPropertiesTheHeadRemoved(
  base: Json,
  head: Json | undefined,
  matchTags: MatchVariantTags,
): Json {
  if (!isObject(base)) return base;
  const rewrite = (before: Json, after: Json | undefined) =>
    withoutDeprecatedPropertiesTheHeadRemoved(before, after, matchTags);
  const headObject = isObject(head) ? head : undefined;
  const headProperties = headObject?.properties;
  const removed =
    isObject(base.properties) && isObject(headProperties)
      ? Object.entries(base.properties).flatMap(([name, property]) =>
          isObject(property) &&
          property.deprecated === true &&
          !Object.hasOwn(headProperties, name)
            ? [name]
            : [],
        )
      : [];
  return Object.fromEntries(
    Object.entries(base).map(([key, value]) => {
      if (key === "properties" && isObject(value)) {
        return [
          key,
          Object.fromEntries(
            Object.entries(value)
              .filter(([name]) => !removed.includes(name))
              .map(([name, property]) => [
                name,
                rewrite(
                  property,
                  isObject(headProperties) &&
                    Object.hasOwn(headProperties, name)
                    ? headProperties[name]
                    : undefined,
                ),
              ]),
          ),
        ];
      }
      if (key === "required" && Array.isArray(value)) {
        return [
          key,
          value.filter(
            (name) => typeof name !== "string" || !removed.includes(name),
          ),
        ];
      }
      if (Array.isArray(value)) {
        const counterparts = counterpartsIn(
          key,
          base,
          headObject,
          value,
          matchTags,
        );
        return [
          key,
          value.map((member, index) => rewrite(member, counterparts[index])),
        ];
      }
      return [
        key,
        rewrite(
          value,
          headObject !== undefined && Object.hasOwn(headObject, key)
            ? headObject[key]
            : undefined,
        ),
      ];
    }),
  );
}

function conjunctionOf(schema: Json): JsonObject[] {
  if (!isObject(schema)) return [];
  return [
    schema,
    ...(Array.isArray(schema.allOf) ? schema.allOf.flatMap(conjunctionOf) : []),
  ];
}

function acceptsOnlyObjects(schema: Json): boolean {
  return conjunctionOf(schema).some(
    (part) => part.nullable !== true && same(typesOf(part), ["object"]),
  );
}

function responseTagsOf(schema: Json): Map<string, string> {
  if (!acceptsOnlyObjects(schema)) return new Map();
  const parts = conjunctionOf(schema);
  const required = new Set(parts.flatMap((part) => namesIn(part.required)));
  const tags = new Map<string, string>();
  for (const part of parts) {
    if (!isObject(part.properties)) continue;
    for (const [name, property] of Object.entries(part.properties)) {
      if (!required.has(name) || !isObject(property)) continue;
      const values = valuesOf(property);
      if (values?.length === 1) tags.set(name, canonical(values[0]));
    }
  }
  return tags;
}

function matchByResponseTag(
  base: Json[],
  head: Json[],
  discriminator: Json | undefined,
): { name: string; indices: number[] } | undefined {
  const baseTags = base.map(responseTagsOf);
  const headTags = head.map(responseTagsOf);
  const explicitName = isObject(discriminator)
    ? discriminator.propertyName
    : undefined;
  const names =
    typeof explicitName === "string"
      ? [explicitName]
      : (baseTags[0]?.keys() ?? []);
  for (const name of names) {
    const before = baseTags.map((tags) => tags.get(name));
    if (before.includes(undefined) || new Set(before).size !== base.length) {
      continue;
    }
    const after = headTags.map((tags) => tags.get(name));
    if (after.includes(undefined) || new Set(after).size !== head.length) {
      return undefined;
    }
    const indices = before.map((value) => after.indexOf(value));
    return indices.includes(-1) ? undefined : { name, indices };
  }
  return undefined;
}

function requiredPropertiesOf(schema: Json): Map<string, Json> {
  const parts = conjunctionOf(schema);
  const required = new Set(parts.flatMap((part) => namesIn(part.required)));
  return new Map(
    [...required].map((name) => {
      const constraints = parts.flatMap((part) =>
        isObject(part.properties) && Object.hasOwn(part.properties, name)
          ? [part.properties[name] ?? null]
          : [],
      );
      return [
        name,
        constraints.length > 1
          ? { allOf: constraints }
          : (constraints[0] ?? {}),
      ];
    }),
  );
}

function withoutTagValue(schema: Json): Json {
  if (!isObject(schema)) return schema;
  const { const: _const, enum: _enum, allOf, ...rest } = schema;
  return Array.isArray(allOf)
    ? { ...rest, allOf: allOf.map(withoutTagValue) }
    : rest;
}

function preservesSharedResponseProperties(
  released: Json[],
  added: Json,
  tag?: string,
): boolean {
  const releasedProperties = released.map(requiredPropertiesOf);
  const addedProperties = requiredPropertiesOf(added);
  const shared = [...(releasedProperties[0]?.keys() ?? [])].filter((name) =>
    releasedProperties.every((properties) => properties.has(name)),
  );
  const schemaOf = (name: string, schema: Json) =>
    name === tag ? withoutTagValue(schema) : schema;
  return shared.every((name) => {
    const property = addedProperties.get(name);
    return (
      property !== undefined &&
      preservesCommonResponseSchema(
        releasedProperties.map((properties) =>
          schemaOf(name, properties.get(name) ?? {}),
        ),
        schemaOf(name, property),
      )
    );
  });
}

function responseUnionsOnlyGainTaggedVariants(
  base: Json | undefined,
  head: Json | undefined,
  references: WeakMap<JsonObject, string>,
): boolean {
  if (same(base, head)) return true;
  const compatible = (before: Json | undefined, after: Json | undefined) =>
    responseUnionsOnlyGainTaggedVariants(before, after, references);
  if (Array.isArray(base) && Array.isArray(head)) {
    return base.length === head.length
      ? base.every((member, index) => compatible(member, head[index]))
      : !holdsUnion(head);
  }
  if (!isObject(base) || !isObject(head)) return !holdsUnion(head);
  return Object.entries(head).every(([key, value]) => {
    const was = Object.hasOwn(base, key) ? base[key] : undefined;
    if (key === "oneOf" || key === "anyOf") {
      if (!Array.isArray(was) || !Array.isArray(value)) return false;
      const tagged = matchByResponseTag(was, value, base.discriminator);
      if (tagged !== undefined) {
        const added = value.filter(
          (_, index) => !tagged.indices.includes(index),
        );
        return (
          added.every((variant) =>
            preservesSharedResponseProperties(was, variant, tagged.name),
          ) &&
          tagged.indices.every((index, before) =>
            compatible(was[before], value[index]),
          )
        );
      }
      if (was.length !== value.length) return false;
      const remaining = [...value];
      return was.every((member) => {
        const ref = isObject(member) ? references.get(member) : undefined;
        const index = remaining.findIndex(
          (candidate) =>
            (ref !== undefined &&
              isObject(candidate) &&
              references.get(candidate) === ref) ||
            same(member, candidate),
        );
        if (index < 0) return false;
        const [matched] = remaining.splice(index, 1);
        return compatible(member, matched);
      });
    }
    return was === undefined || compatible(was, value);
  });
}

function holdsUnion(schema: Json | undefined): boolean {
  if (Array.isArray(schema)) return schema.some(holdsUnion);
  if (!isObject(schema)) return false;
  return (
    Array.isArray(schema.oneOf) ||
    Array.isArray(schema.anyOf) ||
    Object.values(schema).some(holdsUnion)
  );
}

function responsePropertiesOf(schema: Json): JsonObject {
  return Object.assign(
    {},
    ...conjunctionOf(schema).map((part) =>
      isObject(part.properties) ? part.properties : {},
    ),
  );
}

function closedResponseAdditions(
  base: Json | undefined,
  head: Json | undefined,
  path: string,
): string[] {
  if (!isObject(base) || !isObject(head) || same(base, head)) return [];
  const oldProperties = responsePropertiesOf(base);
  const newProperties = responsePropertiesOf(head);
  const added = conjunctionOf(base).some(
    (part) => part.additionalProperties === false,
  )
    ? Object.keys(newProperties)
        .filter(
          (name) =>
            !Object.hasOwn(oldProperties, name) &&
            !(
              isObject(newProperties[name]) &&
              newProperties[name].writeOnly === true
            ),
        )
        .map((name) => `${path}/${name}`)
    : [];
  for (const [name, property] of Object.entries(oldProperties)) {
    added.push(
      ...closedResponseAdditions(
        property,
        newProperties[name],
        `${path}/${name}`,
      ),
    );
  }
  added.push(
    ...closedResponseAdditions(base.items, head.items, `${path}/items`),
  );
  for (const keyword of ["oneOf", "anyOf"] as const) {
    const variants = base[keyword];
    const next = head[keyword];
    if (!Array.isArray(variants) || !Array.isArray(next)) continue;
    const matched = matchByResponseTag(variants, next, base.discriminator);
    for (const [index, prior] of variants.entries()) {
      added.push(
        ...closedResponseAdditions(
          prior,
          next[matched?.indices[index] ?? index],
          path,
        ),
      );
    }
  }
  return added;
}

function addedClosedResponseFields(
  baseOperations: Map<string, JsonObject>,
  headOperations: Map<string, JsonObject>,
): Finding[] {
  return [...baseOperations].flatMap(([at, base]) => {
    const head = headOperations.get(at);
    if (!isObject(base.responses) || !isObject(head?.responses)) return [];
    return Object.entries(base.responses).flatMap(([status, before]) => {
      const after = (head.responses as JsonObject)[status];
      if (
        !isObject(before) ||
        !isObject(after) ||
        !isObject(before.content) ||
        !isObject(after.content)
      )
        return [];
      return Object.entries(before.content).flatMap(([media, oldBody]) => {
        const newBody = (after.content as JsonObject)[media];
        if (!isObject(oldBody) || !isObject(newBody)) return [];
        return closedResponseAdditions(oldBody.schema, newBody.schema, "").map(
          (path) => ({
            file: openApiFile,
            id: "response-closed-object-property-added",
            at,
            text: `the closed ${status} ${media} response gained \`${path}\` [${digestOf(base, head)}]`,
          }),
        );
      });
    });
  });
}

function distinct(findings: Finding[]): Finding[] {
  return findings.filter(
    (finding, index) =>
      findings.findIndex((other) => sameFinding(other, finding)) === index,
  );
}

function oasdiffBreakingFindings(
  oasdiff: string,
  work: string,
  levelsPath: string,
  basePath: string,
  headPath: string,
) {
  const { status, stdout, stderr, error } = spawnSync(
    oasdiff,
    [
      "breaking",
      "--fail-on",
      "WARN",
      "--format",
      "json",
      "--allow-external-refs=false",
      "--severity-levels",
      levelsPath,
      basePath,
      headPath,
    ],
    { encoding: "utf8", cwd: work, maxBuffer: 64 * 1024 * 1024 },
  );
  if (status !== 0 && status !== 1) {
    throw new Error(
      `oasdiff exited with status ${status}: ${error?.message ?? stderr}`,
    );
  }
  const findings = JSON.parse(stdout) as {
    id: string;
    level: number;
    operation: string;
    path: string;
    text: string;
  }[];
  return findings.filter(({ level }) => level >= oasdiffWarningLevel);
}

export function openApiBreakingChanges(
  base: Json,
  head: Json,
  oasdiff: string,
): Finding[] {
  const work = mkdtempSync(join(tmpdir(), "resolay-api-check-"));
  try {
    const basePath = join(work, "base.json");
    const headPath = join(work, "head.json");
    const levelsPath = join(work, "severity-levels.txt");
    const comparedHead = withReferenceWrappersInline(
      head,
      componentSchemasOf(head),
    );
    const comparedBase = withReferenceWrappersInline(
      base,
      componentSchemasOf(base),
    );
    const responseReferences = new WeakMap<JsonObject, string>();
    const baseSchemas = componentSchemasOf(comparedBase);
    const headSchemas = componentSchemasOf(comparedHead);
    const matchTags: MatchVariantTags = (before, after, discriminator) =>
      matchByResponseTag(
        before.map((member) =>
          dereferenced(member, baseSchemas, responseReferences),
        ),
        after.map((member) =>
          dereferenced(member, headSchemas, responseReferences),
        ),
        discriminator,
      );
    writeFileSync(levelsPath, oasdiffSeverityLevels);
    const rewrittenBase = withoutDeprecatedPropertiesTheHeadRemoved(
      comparedBase,
      comparedHead,
      matchTags,
    );
    writeFileSync(
      basePath,
      JSON.stringify(
        withObjectExtensionsInline(rewrittenBase),
        withOmittedItemsExplicit,
      ),
    );
    writeFileSync(
      headPath,
      JSON.stringify(
        withObjectExtensionsInline(comparedHead),
        withOmittedItemsExplicit,
      ),
    );
    const findings = oasdiffBreakingFindings(
      oasdiff,
      work,
      levelsPath,
      basePath,
      headPath,
    );
    const baseOperations = operationsOf(comparedBase, responseReferences);
    let rewrittenBaseOperations: Map<string, JsonObject> | undefined;
    const headOperations = operationsOf(comparedHead, responseReferences);
    const refusedInputs = requestNarrowings(baseOperations, headOperations);
    const compatibleResponseUnions = new Map<string, boolean>();
    return distinct([
      ...findings
        .map(({ id, operation, path, text }) => {
          const at = `${operation} ${path}`;
          return {
            file: openApiFile,
            id,
            at,
            text: `${text} [${digestOf(baseOperations.get(at), headOperations.get(at))}]`,
          };
        })
        .filter(({ id, at }) => {
          if (id === compatibleWhereNoRequestInputIsRefused) {
            return refusedInputs.some((refused) => refused.at === at);
          }
          if (!responseUnionAdditionFindings.has(id)) return true;
          let compatible = compatibleResponseUnions.get(at);
          if (compatible === undefined) {
            rewrittenBaseOperations ??= operationsOf(
              rewrittenBase,
              responseReferences,
            );
            compatible = responseUnionsOnlyGainTaggedVariants(
              rewrittenBaseOperations.get(at)?.responses,
              headOperations.get(at)?.responses,
              responseReferences,
            );
            compatibleResponseUnions.set(at, compatible);
          }
          return !compatible;
        }),
      ...refusedInputs,
      ...addedClosedResponseFields(baseOperations, headOperations),
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

type SchemaChange = { id: string; at: string; text: string };

const lowerBounds = [
  "minimum",
  "exclusiveMinimum",
  "minLength",
  "minItems",
  "minProperties",
];
const upperBounds = [
  "maximum",
  "exclusiveMaximum",
  "maxLength",
  "maxItems",
  "maxProperties",
];
const constraintsThatMustStayAsTheyWere = ["pattern", "format", "multipleOf"];
const keywordsComparedByRule = new Set([
  "type",
  "enum",
  "const",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "uniqueItems",
  ...lowerBounds,
  ...upperBounds,
  ...constraintsThatMustStayAsTheyWere,
]);

const responseValueKeywords = [
  "type",
  "enum",
  "const",
  "uniqueItems",
  ...lowerBounds,
  ...upperBounds,
  ...constraintsThatMustStayAsTheyWere,
];

type Meets = (schema: JsonObject, guarantee: JsonObject) => boolean;

function meetsKeyword(keyword: string): Meets {
  const only = (schema: JsonObject, kept: string[]) =>
    Object.fromEntries(
      Object.entries(schema).filter(([name]) => kept.includes(name)),
    );
  return (schema, guarantee) =>
    inputNarrowings(
      only(schema, responseValueKeywords),
      only(guarantee, [keyword]),
      "",
    ).length === 0;
}

function meetsBound(inclusive: string, exclusive: string, sign: number): Meets {
  const bound = (schema: JsonObject, keyword: string) =>
    schema[keyword] === undefined
      ? Number.NEGATIVE_INFINITY
      : sign * Number(schema[keyword]);
  return (schema, guarantee) => {
    const from = bound(schema, inclusive);
    const above = bound(schema, exclusive);
    return (
      Math.max(from, above) >= bound(guarantee, inclusive) &&
      (from > bound(guarantee, exclusive) ||
        above >= bound(guarantee, exclusive))
    );
  };
}

const responseGuarantees = [
  ...responseValueKeywords.map(meetsKeyword),
  meetsBound("minimum", "exclusiveMinimum", 1),
  meetsBound("maximum", "exclusiveMaximum", -1),
];

function hasUnresolvedReference(value: Json): boolean {
  if (Array.isArray(value)) return value.some(hasUnresolvedReference);
  return (
    isObject(value) &&
    (Object.hasOwn(value, "$ref") ||
      Object.hasOwn(value, "$dynamicRef") ||
      Object.values(value).some(hasUnresolvedReference))
  );
}

function preservesCommonResponseSchema(released: Json[], added: Json): boolean {
  if (isObject(added) && added.writeOnly === true) return false;
  if (released.some((schema) => same(schema, added))) {
    return !hasUnresolvedReference(added);
  }
  const candidates = released.map((schema) => (schema === true ? {} : schema));
  const head = added === true ? {} : added;
  if (!isObject(head) || !candidates.every(isObject)) return false;
  const schemas = candidates.map(withIntersectionMerged);
  const headSchema = withIntersectionMerged(head);
  if (
    [...schemas, headSchema].some((schema) =>
      Object.keys(schema).some(
        (keyword) =>
          !isAnnotation(keyword) &&
          keyword !== "readOnly" &&
          !responseValueKeywords.includes(keyword) &&
          !["properties", "required", "items"].includes(keyword),
      ),
    )
  ) {
    return false;
  }

  const losesSharedGuarantee = responseGuarantees.some((meets) =>
    schemas.some(
      (guarantee) =>
        schemas.every((schema) => meets(schema, guarantee)) &&
        !meets(headSchema, guarantee),
    ),
  );
  if (losesSharedGuarantee) return false;
  if (
    schemas.every((schema) => schema.items !== undefined) &&
    !preservesCommonResponseSchema(
      schemas.map((schema) => schema.items ?? true),
      headSchema.items ?? true,
    )
  ) {
    return false;
  }
  return preservesSharedResponseProperties(schemas, headSchema);
}

function digestOf(before: Json | undefined, after: Json | undefined): string {
  return createHash("sha256")
    .update(`${canonical(before)}\n${canonical(after)}`)
    .digest("hex")
    .slice(0, 12);
}

function changeBetween(
  before: Json | undefined,
  after: Json | undefined,
  id: string,
  at: string,
  text: string,
): SchemaChange {
  return { id, at, text: `${text} [${digestOf(before, after)}]` };
}

type Union = { keyword: "anyOf" | "oneOf"; alternatives: Json[] };

function unionOf(schema: JsonObject): Union | undefined {
  const keywords = Object.keys(schema).filter(
    (key) => !isAnnotation(key) && key !== "discriminator",
  );
  const [keyword] = keywords;
  if (keywords.length !== 1 || (keyword !== "anyOf" && keyword !== "oneOf")) {
    return undefined;
  }
  const alternatives = schema[keyword];
  return Array.isArray(alternatives) ? { keyword, alternatives } : undefined;
}

function typesOf(schema: JsonObject): Json[] | undefined {
  if (schema.type === undefined) return undefined;
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function valuesOf(schema: JsonObject): Json[] | undefined {
  const constant = Object.hasOwn(schema, "const")
    ? [schema.const ?? null]
    : undefined;
  if (!Array.isArray(schema.enum)) return constant;
  return constant === undefined
    ? schema.enum
    : schema.enum.filter((value) => same(value, constant[0]));
}

function shown(value: Json | undefined): string {
  return `\`${typeof value === "string" ? value : canonical(value)}\``;
}

function namesIn(value: Json | undefined): string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
}

function requireDifferentValues(a: Json, b: Json): boolean {
  if (!acceptsOnlyObjects(a) || !acceptsOnlyObjects(b)) return false;
  const propertiesOfB = requiredPropertiesOf(b);
  return [...requiredPropertiesOf(a)].some(([name, property]) =>
    acceptNoCommonInput(property, propertiesOfB.get(name) ?? {}),
  );
}

function acceptNoCommonInput(a: Json, b: Json): boolean {
  if (!isObject(a) || !isObject(b)) return false;
  if (requireDifferentValues(a, b)) return true;
  const valuesOfA = valuesOf(a);
  const valuesOfB = valuesOf(b);
  if (
    valuesOfA !== undefined &&
    valuesOfB !== undefined &&
    !valuesOfA.some((value) => valuesOfB.some((other) => same(other, value)))
  ) {
    return true;
  }
  const typesOfA = typesOf(a);
  const typesOfB = typesOf(b);
  if (typesOfA === undefined || typesOfB === undefined) return false;
  const numeric = (types: Json[]) =>
    types.includes("integer") || types.includes("number");
  return (
    !typesOfA.some((type) => typesOfB.includes(type)) &&
    !(numeric(typesOfA) && numeric(typesOfB))
  );
}

function withoutOneOfEach(alternatives: Json[], taken: Json[]): Json[] {
  const left = [...taken];
  return alternatives.filter((alternative) => {
    const index = left.findIndex((other) => same(other, alternative));
    if (index < 0) return true;
    left.splice(index, 1);
    return false;
  });
}

const keywordsThatConstrainWhateverStandsBesideThem = new Set([
  "type",
  "enum",
  "const",
  "format",
  "pattern",
  "multipleOf",
  "uniqueItems",
  ...lowerBounds,
  ...upperBounds,
]);

function withIntersectionMerged(schema: JsonObject): JsonObject {
  const { allOf, ...beside } = schema;
  if (!Array.isArray(allOf)) return schema;
  const merged: JsonObject = {};
  for (const member of [beside, ...allOf]) {
    if (!isObject(member)) return schema;
    for (const [keyword, value] of Object.entries(
      withIntersectionMerged(member),
    )) {
      const held = merged[keyword];
      if (isAnnotation(keyword)) {
        merged[keyword] = value;
      } else if (!keywordsThatConstrainWhateverStandsBesideThem.has(keyword)) {
        return schema;
      } else if (held === undefined) {
        merged[keyword] = value;
      } else if (!same(held, value)) {
        return schema;
      }
    }
  }
  return merged;
}

function alternativeNarrowings(
  baseSchema: JsonObject,
  head: JsonObject,
  at: string,
): SchemaChange[] {
  const baseUnion = unionOf(baseSchema);
  const headUnion = unionOf(head);
  const baseAlternatives = baseUnion?.alternatives ?? [baseSchema];
  const headAlternatives = headUnion?.alternatives ?? [head];
  const refused = baseAlternatives.flatMap((alternative, index) => {
    const candidates = headAlternatives.map((headAlternative) =>
      inputNarrowings(alternative, headAlternative, at),
    );
    if (candidates.some((changes) => changes.length === 0)) return [];
    const inTheSamePlace = candidates[index];
    return inTheSamePlace !== undefined &&
      baseAlternatives.length === headAlternatives.length
      ? inTheSamePlace.map((change) => ({
          ...change,
          text: `${change.text} [${digestOf(baseAlternatives, headAlternatives)}]`,
        }))
      : [
          changeBetween(
            alternative,
            headAlternatives,
            "alternative-removed",
            at,
            `no longer accepts the alternative ${shown(alternative)}`,
          ),
        ];
  });
  if (headUnion?.keyword !== "oneOf") return refused;
  const joined =
    baseUnion?.keyword === "oneOf"
      ? withoutOneOfEach(headAlternatives, baseAlternatives)
      : headAlternatives;
  return [
    ...refused,
    ...joined
      .filter((alternative) =>
        headAlternatives.some(
          (other) =>
            other !== alternative && !acceptNoCommonInput(alternative, other),
        ),
      )
      .map((alternative) =>
        changeBetween(
          baseAlternatives,
          alternative,
          "one-of-alternative-added",
          at,
          `the alternative ${shown(alternative)} joined a \`oneOf\`, which refuses an input that matches two alternatives`,
        ),
      ),
  ];
}

export function inputNarrowings(
  base: Json,
  head: Json,
  at: string,
): SchemaChange[] {
  if (same(base, head) || head === true || base === false) return [];
  const baseSchema = base === true ? {} : base;
  if (!isObject(baseSchema) || !isObject(head)) {
    return [
      changeBetween(base, head, "schema-changed", at, "the schema changed"),
    ];
  }
  const mergedBase = withIntersectionMerged(baseSchema);
  const mergedHead = withIntersectionMerged(head);
  if (mergedBase !== baseSchema || mergedHead !== head) {
    return inputNarrowings(mergedBase, mergedHead, at);
  }
  if (unionOf(baseSchema) !== undefined || unionOf(head) !== undefined) {
    return alternativeNarrowings(baseSchema, head, at);
  }
  const changes: SchemaChange[] = [];

  const baseTypes = typesOf(baseSchema);
  const headTypes = typesOf(head);
  if (headTypes !== undefined) {
    const narrowed = (text: string) =>
      changeBetween(baseSchema.type, head.type, "type-narrowed", at, text);
    if (baseTypes === undefined) {
      changes.push(narrowed(`accepts only the type ${shown(head.type)}`));
    } else {
      changes.push(
        ...baseTypes
          .filter(
            (type) =>
              !headTypes.includes(type) &&
              !(type === "integer" && headTypes.includes("number")),
          )
          .map((type) => narrowed(`no longer accepts the type ${shown(type)}`)),
      );
    }
  }

  const baseValues = valuesOf(baseSchema);
  const headValues = valuesOf(head);
  if (headValues !== undefined) {
    if (baseValues === undefined) {
      changes.push(
        changeBetween(
          baseValues,
          headValues,
          "value-narrowed",
          at,
          `accepts only the values ${shown(headValues)}`,
        ),
      );
    } else {
      changes.push(
        ...baseValues
          .filter((value) => !headValues.some((kept) => same(kept, value)))
          .map((value) =>
            changeBetween(
              baseValues,
              headValues,
              "enum-value-removed",
              at,
              `removed the value ${shown(value)}`,
            ),
          ),
      );
    }
  }

  const tightened = (keyword: string): SchemaChange =>
    changeBetween(
      baseSchema[keyword],
      head[keyword],
      "constraint-tightened",
      at,
      `\`${keyword}\` is ${shown(head[keyword])}, and was ${
        baseSchema[keyword] === undefined
          ? "not set"
          : shown(baseSchema[keyword])
      }`,
    );
  for (const keyword of lowerBounds) {
    const now = head[keyword];
    const was = baseSchema[keyword];
    if (typeof now === "number" && !(typeof was === "number" && now <= was)) {
      changes.push(tightened(keyword));
    }
  }
  for (const keyword of upperBounds) {
    const now = head[keyword];
    const was = baseSchema[keyword];
    if (typeof now === "number" && !(typeof was === "number" && now >= was)) {
      changes.push(tightened(keyword));
    }
  }
  for (const keyword of constraintsThatMustStayAsTheyWere) {
    if (
      head[keyword] !== undefined &&
      !same(head[keyword], baseSchema[keyword])
    ) {
      changes.push(tightened(keyword));
    }
  }
  if (head.uniqueItems === true && baseSchema.uniqueItems !== true) {
    changes.push(tightened("uniqueItems"));
  }

  const baseProperties = isObject(baseSchema.properties)
    ? baseSchema.properties
    : {};
  const headProperties = isObject(head.properties) ? head.properties : {};
  const baseRequired = namesIn(baseSchema.required);
  for (const name of namesIn(head.required)) {
    if (baseRequired.includes(name)) continue;
    const known = Object.hasOwn(baseProperties, name);
    changes.push(
      changeBetween(
        known ? baseProperties[name] : undefined,
        headProperties[name],
        known ? "property-became-required" : "required-property-added",
        at,
        known
          ? `the property \`${name}\` became required`
          : `added the required property \`${name}\``,
      ),
    );
  }
  for (const [name, property] of Object.entries(baseProperties)) {
    if (Object.hasOwn(headProperties, name)) {
      changes.push(
        ...inputNarrowings(
          property,
          headProperties[name] ?? null,
          `${at}/properties/${name}`,
        ),
      );
    } else if (!(isObject(property) && property.deprecated === true)) {
      changes.push(
        changeBetween(
          property,
          undefined,
          "property-removed",
          at,
          `removed the property \`${name}\` without deprecation`,
        ),
      );
    }
  }

  const baseAdditional = baseSchema.additionalProperties ?? true;
  const headAdditional = head.additionalProperties ?? true;
  if (
    isObject(baseAdditional) &&
    !Object.keys(baseAdditional).every(isAnnotation)
  ) {
    for (const [name, property] of Object.entries(headProperties)) {
      if (Object.hasOwn(baseProperties, name)) continue;
      const place = `${at}/properties/${name}`;
      changes.push(...inputNarrowings(baseAdditional, property, place));
    }
  }
  if (headAdditional !== true && baseAdditional !== false) {
    changes.push(
      ...(isObject(baseAdditional) && isObject(headAdditional)
        ? inputNarrowings(
            baseAdditional,
            headAdditional,
            `${at}/additionalProperties`,
          )
        : [
            changeBetween(
              baseAdditional,
              headAdditional,
              "additional-properties-narrowed",
              at,
              "no longer accepts the other properties it accepted",
            ),
          ]),
    );
  }

  if (head.items !== undefined) {
    changes.push(
      ...inputNarrowings(baseSchema.items ?? true, head.items, `${at}/items`),
    );
  }

  const otherKeywords = new Set(
    [...Object.keys(baseSchema), ...Object.keys(head)].filter(
      (keyword) =>
        !isAnnotation(keyword) && !keywordsComparedByRule.has(keyword),
    ),
  );
  for (const keyword of otherKeywords) {
    if (!same(baseSchema[keyword], head[keyword])) {
      changes.push(
        changeBetween(
          baseSchema[keyword],
          head[keyword],
          "schema-changed",
          at,
          `\`${keyword}\` changed`,
        ),
      );
    }
  }
  return changes;
}

function dereferenced(
  schema: Json,
  componentSchemas: JsonObject,
  references: WeakMap<JsonObject, string>,
  open: string[] = [],
): Json {
  if (Array.isArray(schema)) {
    return schema.map((member) =>
      dereferenced(member, componentSchemas, references, open),
    );
  }
  if (!isObject(schema)) return schema;
  const { $ref, ...beside } = schema;
  const [, name] =
    typeof $ref === "string" ? (componentSchemaReference.exec($ref) ?? []) : [];
  const named =
    name !== undefined && Object.hasOwn(componentSchemas, name)
      ? componentSchemas[name]
      : undefined;
  if (name !== undefined && isObject(named) && !open.includes(name)) {
    const resolved = dereferenced(
      { ...named, ...beside },
      componentSchemas,
      references,
      [...open, name],
    );
    if (isObject(resolved)) references.set(resolved, name);
    return resolved;
  }
  return Object.fromEntries(
    Object.entries(schema).map(([key, member]) => [
      key,
      dereferenced(member, componentSchemas, references, open),
    ]),
  );
}

const operationMethods = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
];

function operationsOf(
  document: Json,
  references: WeakMap<JsonObject, string>,
): Map<string, JsonObject> {
  const componentSchemas = componentSchemasOf(document);
  const paths =
    isObject(document) && isObject(document.paths) ? document.paths : {};
  const found = new Map<string, JsonObject>();
  for (const [path, item] of Object.entries(paths)) {
    if (!isObject(item)) continue;
    for (const method of operationMethods) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      const resolved = dereferenced(
        {
          ...operation,
          parameters: [item.parameters, operation.parameters].flatMap(
            (parameters) => (Array.isArray(parameters) ? parameters : []),
          ),
        },
        componentSchemas,
        references,
      );
      if (isObject(resolved)) {
        found.set(`${method.toUpperCase()} ${path}`, resolved);
      }
    }
  }
  return found;
}

function requestSchemasOf(operation: JsonObject): Map<string, Json> {
  const found = new Map<string, Json>();
  for (const parameter of Array.isArray(operation.parameters)
    ? operation.parameters
    : []) {
    if (
      isObject(parameter) &&
      typeof parameter.in === "string" &&
      typeof parameter.name === "string" &&
      parameter.schema !== undefined
    ) {
      found.set(
        `the ${parameter.in} parameter \`${parameter.name}\``,
        parameter.schema,
      );
    }
  }
  const body = operation.requestBody;
  const content = isObject(body) && isObject(body.content) ? body.content : {};
  for (const [mediaType, media] of Object.entries(content)) {
    if (isObject(media) && media.schema !== undefined) {
      found.set(`the \`${mediaType}\` request body`, media.schema);
    }
  }
  return found;
}

export function requestNarrowings(
  baseOperations: Map<string, JsonObject>,
  headOperations: Map<string, JsonObject>,
): Finding[] {
  return [...baseOperations].flatMap(([operation, baseOperation]) => {
    const headOperation = headOperations.get(operation);
    if (headOperation === undefined) return [];
    const headSchemas = requestSchemasOf(headOperation);
    return [...requestSchemasOf(baseOperation)].flatMap(([place, schema]) => {
      const headSchema = headSchemas.get(place);
      return headSchema === undefined
        ? []
        : inputNarrowings(schema, headSchema, "").map(({ id, at, text }) => ({
            file: openApiFile,
            id: `request-input-${id}`,
            at: operation,
            text: `${place}${at}: ${text}`,
          }));
    });
  });
}

type McpTool = { name: string; deprecated?: boolean; inputSchema: Json };

export type McpToolList = { tools: McpTool[] };

const keywordsHoldingNamedSchemas = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

const keywordsHoldingSchemas = new Set([
  ...keywordsHoldingAlternatives,
  "additionalItems",
  "additionalProperties",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "prefixItems",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

function normalizeOpenMcpObjects(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(normalizeOpenMcpObjects);
  if (!isObject(schema)) return schema;
  const normalized = Object.fromEntries(
    Object.entries(schema).map(([keyword, value]) => {
      if (keywordsHoldingSchemas.has(keyword)) {
        return [keyword, normalizeOpenMcpObjects(value)];
      }
      if (keywordsHoldingNamedSchemas.has(keyword) && isObject(value)) {
        return [
          keyword,
          Object.fromEntries(
            Object.entries(value).map(([name, child]) => [
              name,
              normalizeOpenMcpObjects(child),
            ]),
          ),
        ];
      }
      return [keyword, value];
    }),
  );
  if (
    normalized.additionalProperties === true ||
    same(normalized.additionalProperties, {})
  ) {
    delete normalized.additionalProperties;
  }
  return normalized;
}

export function mcpToolBreakingChanges(
  base: McpToolList,
  head: McpToolList,
): Finding[] {
  return base.tools
    .flatMap((baseTool): SchemaChange[] => {
      const headTool = head.tools.find(({ name }) => name === baseTool.name);
      if (headTool !== undefined) {
        return inputNarrowings(
          normalizeOpenMcpObjects(baseTool.inputSchema),
          normalizeOpenMcpObjects(headTool.inputSchema),
          baseTool.name,
        );
      }
      return baseTool.deprecated === true
        ? []
        : [
            {
              id: "tool-removed",
              at: baseTool.name,
              text: "removed the tool without deprecation",
            },
          ];
    })
    .map(({ id, at, text }) => ({
      file: mcpToolsFile,
      id: `mcp-${id}`,
      at,
      text,
    }));
}

function sameFinding(a: Finding, b: Finding): boolean {
  return (
    a.file === b.file && a.id === b.id && a.at === b.at && a.text === b.text
  );
}

const acknowledgementKeys = ["baseTag", "file", "id", "at", "text", "reason"];

function isAcknowledgement(entry: Json): entry is Json & Acknowledgement {
  return (
    isObject(entry) &&
    Object.keys(entry).length === acknowledgementKeys.length &&
    acknowledgementKeys.every((key) => {
      const value = entry[key];
      return typeof value === "string" && value.trim() !== "";
    })
  );
}

function isMcpTool(tool: Json): tool is Json & McpTool {
  return (
    isObject(tool) &&
    typeof tool.name === "string" &&
    tool.inputSchema !== undefined &&
    (tool.deprecated === undefined || typeof tool.deprecated === "boolean")
  );
}

export function acknowledgementsIn(content: Json): Acknowledgement[] {
  if (!Array.isArray(content)) {
    throw new Error(`${acknowledgedFile} must hold a JSON array.`);
  }
  return content.map((entry, index) => {
    if (!isAcknowledgement(entry)) {
      throw new Error(
        `${acknowledgedFile}: entry ${index + 1} must have exactly the non-empty strings ${acknowledgementKeys.join(", ")}.`,
      );
    }
    return entry;
  });
}

export function mcpToolListIn(content: Json, file: string): McpToolList {
  const tools = isObject(content) ? content.tools : undefined;
  if (!Array.isArray(tools) || !tools.every(isMcpTool)) {
    throw new Error(
      `${file} must hold \`tools\`, a list of objects with a \`name\` and an \`inputSchema\`.`,
    );
  }
  return { tools };
}

export function judged(
  findings: Finding[],
  acknowledgements: Acknowledgement[],
  baseTag: string,
  releaseTags: string[] = [],
): {
  breaking: Finding[];
  applied: Acknowledgement[];
  expired: Acknowledgement[];
  outdated: Acknowledgement[];
  matchingNothing: Acknowledgement[];
} {
  const current = acknowledgements.filter((entry) => entry.baseTag === baseTag);
  const knownTags = new Set([...releaseTags, baseTag]);
  const applied = current.filter((entry) =>
    findings.some((finding) => sameFinding(entry, finding)),
  );
  const outdated = acknowledgements.filter(
    (entry) =>
      knownTags.has(entry.baseTag) && isLaterRelease(baseTag, entry.baseTag),
  );
  return {
    breaking: findings.filter(
      (finding) => !current.some((entry) => sameFinding(entry, finding)),
    ),
    applied,
    expired: acknowledgements.filter(
      (entry) => entry.baseTag !== baseTag && !outdated.includes(entry),
    ),
    outdated,
    matchingNothing: current.filter((entry) => !applied.includes(entry)),
  };
}

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repository,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function lines(output: string): string[] {
  return output.split("\n").filter((line) => line !== "");
}

const zeroMajorTag = /^v0\.(\d+)\.(\d+)$/;

function releaseOf(tag: string): { minor: number; patch: number } | undefined {
  const [, minor, patch] = zeroMajorTag.exec(tag) ?? [];
  return minor === undefined || patch === undefined
    ? undefined
    : { minor: Number(minor), patch: Number(patch) };
}

function isLaterRelease(tag: string, than: string | undefined): boolean {
  const release = releaseOf(tag);
  const other = than === undefined ? undefined : releaseOf(than);
  if (release === undefined) return false;
  return (
    other === undefined ||
    release.minor > other.minor ||
    (release.minor === other.minor && release.patch > other.patch)
  );
}

export function previousReleaseTag(
  tagsMergedIntoHead: string[],
  tagsAtHead: string[],
): string | undefined {
  return tagsMergedIntoHead
    .filter((tag) => !tagsAtHead.includes(tag))
    .reduce<string | undefined>(
      (latest, tag) => (isLaterRelease(tag, latest) ? tag : latest),
      undefined,
    );
}

export function releaseTagsIn(
  lsRemoteTags: string,
): { tag: string; commit: string }[] {
  const commitOf = new Map<string, string>();
  for (const line of lines(lsRemoteTags)) {
    const [commit, ref] = line.split("\t");
    const tag = ref?.replace(/^refs\/tags\//, "");
    if (commit === undefined || tag === undefined) continue;
    if (tag.endsWith("^{}")) commitOf.set(tag.slice(0, -3), commit);
    else if (!commitOf.has(tag)) commitOf.set(tag, commit);
  }
  return [...commitOf]
    .filter(([tag]) => zeroMajorTag.test(tag))
    .map(([tag, commit]) => ({ tag, commit }));
}

function isAncestorOfHead(commit: string): boolean {
  return (
    spawnSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], {
      cwd: repository,
    }).status === 0
  );
}

function newerOriginRelease(localTag: string | undefined) {
  if (!lines(git("remote")).includes("origin")) return;
  const head = git("rev-parse", "HEAD").trim();
  let newest: { tag: string; commit: string } | undefined;
  for (const release of releaseTagsIn(git("ls-remote", "--tags", "origin"))) {
    if (
      release.commit !== head &&
      isLaterRelease(release.tag, newest?.tag ?? localTag) &&
      isAncestorOfHead(release.commit)
    )
      newest = release;
  }
  return newest;
}

export function onOneLine(text: string): string {
  return text.replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function workflowCommandData(text: string): string {
  return onOneLine(text.replaceAll("%", "%25"));
}

function annotation(kind: "notice" | "warning", message: string): void {
  process.stdout.write(
    process.env.GITHUB_ACTIONS === "true"
      ? `::${kind}::${workflowCommandData(message)}\n`
      : `${kind === "warning" ? "Warning: " : ""}${onOneLine(message)}\n`,
  );
}

function fileAt(tag: string, file: string): Json | undefined {
  return lines(git("ls-tree", "--name-only", tag, "--", file)).length === 0
    ? undefined
    : (JSON.parse(git("show", `${tag}:${file}`)) as Json);
}

function workingTreeFile(file: string): Json {
  return JSON.parse(readFileSync(join(repository, file), "utf8")) as Json;
}

function described({ file, id, at, text }: Finding): string {
  return `${file}: ${at}: ${text} (${id})`;
}

function main(): void {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
    throw new Error(
      "The API check needs the full history and its tags to find the previous release. Run `git fetch --unshallow --tags`.",
    );
  }
  const localTag = previousReleaseTag(
    lines(git("tag", "--merged", "HEAD")),
    lines(git("tag", "--points-at", "HEAD")),
  );
  const newer =
    process.env.CI === "true" ? newerOriginRelease(localTag) : undefined;
  const baseTag = newer?.tag ?? localTag;
  if (baseTag === undefined) {
    annotation(
      "notice",
      "No earlier release tag, so there is no API to compare with.",
    );
    return;
  }
  const findings: Finding[] = [];
  const failures: string[] = [];

  const revision = newer?.commit ?? baseTag;
  const baseOpenApi = fileAt(revision, openApiFile);
  if (baseOpenApi === undefined) {
    failures.push(
      `${baseTag} has no ${openApiFile}, so the API cannot be compared.`,
    );
  } else {
    const work = mkdtempSync(join(tmpdir(), "resolay-oasdiff-"));
    try {
      findings.push(
        ...openApiBreakingChanges(
          baseOpenApi,
          workingTreeFile(openApiFile),
          oasdiffIn(work),
        ),
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  const taggedTools = fileAt(revision, mcpToolsFile);
  if (taggedTools === undefined) {
    failures.push(
      `${baseTag} has no ${mcpToolsFile}, so the MCP tools cannot be compared.`,
    );
  } else {
    findings.push(
      ...mcpToolBreakingChanges(
        mcpToolListIn(taggedTools, `${baseTag}:${mcpToolsFile}`),
        mcpToolListIn(workingTreeFile(mcpToolsFile), mcpToolsFile),
      ),
    );
  }

  const { breaking, applied, expired, outdated, matchingNothing } = judged(
    findings,
    existsSync(join(repository, acknowledgedFile))
      ? acknowledgementsIn(workingTreeFile(acknowledgedFile))
      : [],
    baseTag,
    lines(git("tag", "--merged", "HEAD")),
  );
  if (outdated.length > 0) {
    annotation(
      "notice",
      `${acknowledgedFile}: ${outdated.length} earlier acknowledgement entries are ignored; remove them when adding the next entry.`,
    );
  }
  for (const entry of applied) {
    annotation(
      "warning",
      `Acknowledged breaking change since ${baseTag}: ${described(entry)}. Reason: ${entry.reason}`,
    );
  }
  failures.push(
    ...breaking.map(described),
    ...expired.map(
      (entry) =>
        `${acknowledgedFile}: the entry is for ${entry.baseTag}, and the previous release is ${baseTag}, remove it: ${described(entry)}`,
    ),
    ...matchingNothing.map(
      (entry) =>
        `${acknowledgedFile}: no longer found, remove the entry: ${described(entry)}`,
    ),
  );

  if (failures.length > 0) {
    process.stderr.write(
      `Breaking API changes since ${baseTag}. Only an item that ${baseTag} marks deprecated may be removed. See https://docs.resolay.com/api-stability.\n${failures.map((failure) => `  ${onOneLine(failure)}\n`).join("")}`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    applied.length === 0
      ? `No breaking API change since ${baseTag}.\n`
      : `${applied.length} acknowledged breaking API changes since ${baseTag}, and no other.\n`,
  );
}

if (import.meta.main) main();

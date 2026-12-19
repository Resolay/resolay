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
  "response-property-one-of-added",
  "response-body-one-of-added",
  "response-property-any-of-added",
  "response-body-any-of-added",
];

const compatibleChangesOasdiffRanksAsWarning = [
  "request-body-wrapped-in-one-of-original-preserved",
  "response-body-wrapped-in-one-of-original-preserved",
];

const oasdiffSeverityLevels = [
  ...breakingChangesOasdiffRanksAsInformation.map((id) => `${id} err`),
  ...additiveChangesOasdiffRanksAsError.map((id) => `${id} info`),
  ...compatibleChangesOasdiffRanksAsWarning.map((id) => `${id} info`),
]
  .map((line) => `${line}\n`)
  .join("");

const oasdiffWarningLevel = 2;

const repository = fileURLToPath(new URL("..", import.meta.url));
const openApiFile = "packages/schema/openapi.json";
const mcpToolsFile = "packages/mcp/tools.json";
const acknowledgedFile = "packages/schema/api-breaking-acknowledged.json";

const mcpToolsOfReleasesBeforeTheToolList: Record<string, string> = {
  "v0.2.0": "packages/mcp/tools.v0.2.0.json",
};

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

function annotatedReference(members: Json[]): JsonObject | undefined {
  if (members.length !== 2) return undefined;
  const reference = members.find(
    (member): member is JsonObject =>
      isObject(member) &&
      typeof member.$ref === "string" &&
      Object.keys(member).length === 1,
  );
  const annotations = members.find(
    (member): member is JsonObject =>
      isObject(member) &&
      member !== reference &&
      Object.keys(member).every((key) => annotationKeywords.has(key)),
  );
  return reference === undefined || annotations === undefined
    ? undefined
    : { ...reference, ...annotations };
}

function withAnnotatedReferencesInline(value: Json): Json {
  if (Array.isArray(value)) return value.map(withAnnotatedReferencesInline);
  if (!isObject(value)) return value;
  const { allOf, ...rest } = value;
  const inline = Array.isArray(allOf) ? annotatedReference(allOf) : undefined;
  return Object.fromEntries(
    Object.entries(inline === undefined ? value : { ...rest, ...inline }).map(
      ([key, member]) => [key, withAnnotatedReferencesInline(member)],
    ),
  );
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

function withoutDeprecatedPropertiesTheHeadRemoved(
  base: Json,
  head: Json | undefined,
): Json {
  if (!isObject(base)) return base;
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
                withoutDeprecatedPropertiesTheHeadRemoved(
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
        return [
          key,
          value.map((member) =>
            withoutDeprecatedPropertiesTheHeadRemoved(
              member,
              counterpartIn(key, base, headObject, member),
            ),
          ),
        ];
      }
      return [
        key,
        withoutDeprecatedPropertiesTheHeadRemoved(
          value,
          headObject !== undefined && Object.hasOwn(headObject, key)
            ? headObject[key]
            : undefined,
        ),
      ];
    }),
  );
}

function distinct(findings: Finding[]): Finding[] {
  return findings.filter(
    (finding, index) =>
      findings.findIndex((other) => sameFinding(other, finding)) === index,
  );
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
    const comparedHead = withAnnotatedReferencesInline(head);
    writeFileSync(
      basePath,
      JSON.stringify(
        withoutDeprecatedPropertiesTheHeadRemoved(
          withAnnotatedReferencesInline(base),
          comparedHead,
        ),
      ),
    );
    writeFileSync(headPath, JSON.stringify(comparedHead));
    writeFileSync(levelsPath, oasdiffSeverityLevels);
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
    return distinct(
      findings
        .filter(({ level }) => level >= oasdiffWarningLevel)
        .map(({ id, operation, path, text }) => ({
          file: openApiFile,
          id,
          at: `${operation} ${path}`,
          text,
        })),
    );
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

function alternativesOf(schema: JsonObject): Json[] | undefined {
  const keywords = Object.keys(schema).filter(
    (key) => !annotationKeywords.has(key),
  );
  const [only] = keywords;
  const alternatives =
    keywords.length === 1 && (only === "anyOf" || only === "oneOf")
      ? schema[only]
      : undefined;
  return Array.isArray(alternatives) ? alternatives : undefined;
}

function typesOf(schema: JsonObject): Json[] | undefined {
  if (schema.type === undefined) return undefined;
  return Array.isArray(schema.type) ? schema.type : [schema.type];
}

function valuesOf(schema: JsonObject): Json[] | undefined {
  if (Array.isArray(schema.enum)) return schema.enum;
  return Object.hasOwn(schema, "const") ? [schema.const ?? null] : undefined;
}

function shown(value: Json | undefined): string {
  return `\`${typeof value === "string" ? value : canonical(value)}\``;
}

function namesIn(value: Json | undefined): string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
}

function alternativeNarrowings(
  baseAlternatives: Json[],
  headAlternatives: Json[],
  at: string,
): SchemaChange[] {
  return baseAlternatives.flatMap((alternative) => {
    const candidates = headAlternatives.map((headAlternative) =>
      inputNarrowings(alternative, headAlternative, at),
    );
    if (candidates.some((changes) => changes.length === 0)) return [];
    const [closest] = candidates.sort((a, b) => a.length - b.length);
    return closest !== undefined &&
      baseAlternatives.length === headAlternatives.length
      ? closest
      : [
          {
            id: "mcp-alternative-removed",
            at,
            text: `no longer accepts the alternative ${shown(alternative)}`,
          },
        ];
  });
}

export function inputNarrowings(
  base: Json,
  head: Json,
  at: string,
): SchemaChange[] {
  if (same(base, head) || head === true || base === false) return [];
  const baseSchema = base === true ? {} : base;
  if (!isObject(baseSchema) || !isObject(head)) {
    return [{ id: "mcp-schema-changed", at, text: "the schema changed" }];
  }
  const baseAlternatives = alternativesOf(baseSchema);
  const headAlternatives = alternativesOf(head);
  if (baseAlternatives !== undefined || headAlternatives !== undefined) {
    return alternativeNarrowings(
      baseAlternatives ?? [baseSchema],
      headAlternatives ?? [head],
      at,
    );
  }
  const changes: SchemaChange[] = [];

  const baseTypes = typesOf(baseSchema);
  const headTypes = typesOf(head);
  if (headTypes !== undefined) {
    if (baseTypes === undefined) {
      changes.push({
        id: "mcp-type-narrowed",
        at,
        text: `accepts only the type ${shown(head.type)}`,
      });
    } else {
      changes.push(
        ...baseTypes
          .filter(
            (type) =>
              !headTypes.includes(type) &&
              !(type === "integer" && headTypes.includes("number")),
          )
          .map((type) => ({
            id: "mcp-type-narrowed",
            at,
            text: `no longer accepts the type ${shown(type)}`,
          })),
      );
    }
  }

  const baseValues = valuesOf(baseSchema);
  const headValues = valuesOf(head);
  if (headValues !== undefined) {
    if (baseValues === undefined) {
      changes.push({
        id: "mcp-value-narrowed",
        at,
        text: `accepts only the values ${shown(headValues)}`,
      });
    } else {
      changes.push(
        ...baseValues
          .filter((value) => !headValues.some((kept) => same(kept, value)))
          .map((value) => ({
            id: "mcp-enum-value-removed",
            at,
            text: `removed the value ${shown(value)}`,
          })),
      );
    }
  }

  const tightened = (keyword: string): SchemaChange => ({
    id: "mcp-constraint-tightened",
    at,
    text: `\`${keyword}\` is ${shown(head[keyword])}, and was ${
      baseSchema[keyword] === undefined ? "not set" : shown(baseSchema[keyword])
    }`,
  });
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
    changes.push(
      Object.hasOwn(baseProperties, name)
        ? {
            id: "mcp-property-became-required",
            at,
            text: `the property \`${name}\` became required`,
          }
        : {
            id: "mcp-required-property-added",
            at,
            text: `added the required property \`${name}\``,
          },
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
      changes.push({
        id: "mcp-property-removed",
        at,
        text: `removed the property \`${name}\` without deprecation`,
      });
    }
  }

  const baseAdditional = baseSchema.additionalProperties ?? true;
  const headAdditional = head.additionalProperties ?? true;
  if (headAdditional !== true && baseAdditional !== false) {
    changes.push(
      ...(isObject(baseAdditional) && isObject(headAdditional)
        ? inputNarrowings(
            baseAdditional,
            headAdditional,
            `${at}/additionalProperties`,
          )
        : [
            {
              id: "mcp-additional-properties-narrowed",
              at,
              text: "no longer accepts the other properties it accepted",
            },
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
        !annotationKeywords.has(keyword) &&
        !keywordsComparedByRule.has(keyword),
    ),
  );
  for (const keyword of otherKeywords) {
    if (!same(baseSchema[keyword], head[keyword])) {
      changes.push({
        id: "mcp-schema-changed",
        at,
        text: `\`${keyword}\` changed`,
      });
    }
  }
  return changes;
}

type McpTool = { name: string; deprecated?: boolean; inputSchema: Json };

export type McpToolList = { tools: McpTool[] };

export function mcpToolBreakingChanges(
  base: McpToolList,
  head: McpToolList,
): Finding[] {
  return base.tools
    .flatMap((baseTool): SchemaChange[] => {
      const headTool = head.tools.find(({ name }) => name === baseTool.name);
      if (headTool !== undefined) {
        return inputNarrowings(
          baseTool.inputSchema,
          headTool.inputSchema,
          baseTool.name,
        );
      }
      return baseTool.deprecated === true
        ? []
        : [
            {
              id: "mcp-tool-removed",
              at: baseTool.name,
              text: "removed the tool without deprecation",
            },
          ];
    })
    .map((change) => ({ file: mcpToolsFile, ...change }));
}

function sameFinding(a: Finding, b: Finding): boolean {
  return (
    a.file === b.file && a.id === b.id && a.at === b.at && a.text === b.text
  );
}

const acknowledgementKeys = ["baseTag", "file", "id", "at", "text", "reason"];

export function acknowledgementsIn(content: Json): Acknowledgement[] {
  if (!Array.isArray(content)) {
    throw new Error(`${acknowledgedFile} must hold a JSON array.`);
  }
  return content.map((entry, index) => {
    const valid =
      isObject(entry) &&
      Object.keys(entry).length === acknowledgementKeys.length &&
      acknowledgementKeys.every(
        (key) => typeof entry[key] === "string" && entry[key].trim() !== "",
      );
    if (!valid) {
      throw new Error(
        `${acknowledgedFile}: entry ${index + 1} must have exactly the non-empty strings ${acknowledgementKeys.join(", ")}.`,
      );
    }
    return entry as Acknowledgement;
  });
}

export function judged(
  findings: Finding[],
  acknowledgements: Acknowledgement[],
  baseTag: string,
): {
  breaking: Finding[];
  applied: Acknowledgement[];
  expired: Acknowledgement[];
  matchingNothing: Acknowledgement[];
} {
  const current = acknowledgements.filter((entry) => entry.baseTag === baseTag);
  const applied = current.filter((entry) =>
    findings.some((finding) => sameFinding(entry, finding)),
  );
  return {
    breaking: findings.filter(
      (finding) => !current.some((entry) => sameFinding(entry, finding)),
    ),
    applied,
    expired: acknowledgements.filter((entry) => entry.baseTag !== baseTag),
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

export function previousReleaseTag(
  tagsMergedIntoHead: string[],
  tagsAtHead: string[],
): string | undefined {
  return tagsMergedIntoHead
    .filter((tag) => !tagsAtHead.includes(tag))
    .flatMap((tag) => {
      const [, minor, patch] = zeroMajorTag.exec(tag) ?? [];
      return minor === undefined || patch === undefined
        ? []
        : [{ tag, minor: Number(minor), patch: Number(patch) }];
    })
    .sort((a, b) => a.minor - b.minor || a.patch - b.patch)
    .at(-1)?.tag;
}

export function releaseTagsNotAt(head: string, lsRemoteTags: string): string[] {
  const commitOf = new Map<string, string>();
  for (const line of lines(lsRemoteTags)) {
    const [commit, ref] = line.split("\t");
    const tag = ref?.replace(/^refs\/tags\//, "");
    if (commit === undefined || tag === undefined) continue;
    if (tag.endsWith("^{}")) commitOf.set(tag.slice(0, -3), commit);
    else if (!commitOf.has(tag)) commitOf.set(tag, commit);
  }
  return [...commitOf]
    .filter(([tag, commit]) => zeroMajorTag.test(tag) && commit !== head)
    .map(([tag]) => tag);
}

function releaseTagsHeadDoesNotCarry(tagsAtHead: string[]): string[] {
  const local = lines(git("tag", "--list")).filter(
    (tag) => zeroMajorTag.test(tag) && !tagsAtHead.includes(tag),
  );
  const remote = lines(git("remote")).includes("origin")
    ? releaseTagsNotAt(
        git("rev-parse", "HEAD").trim(),
        git("ls-remote", "--tags", "origin"),
      )
    : [];
  return [...new Set([...local, ...remote])];
}

function annotation(kind: "notice" | "warning", message: string): void {
  process.stdout.write(
    process.env.GITHUB_ACTIONS === "true"
      ? `::${kind}::${message}\n`
      : `${kind === "warning" ? "Warning: " : ""}${message}\n`,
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
  const tagsAtHead = lines(git("tag", "--points-at", "HEAD"));
  const baseTag = previousReleaseTag(
    lines(git("tag", "--merged", "HEAD")),
    tagsAtHead,
  );
  if (baseTag === undefined) {
    const elsewhere =
      process.env.CI === "true" ? releaseTagsHeadDoesNotCarry(tagsAtHead) : [];
    if (elsewhere.length > 0) {
      throw new Error(
        `The repository has the release tags ${elsewhere.join(", ")}, but none of them is merged into HEAD here, so there is no release to compare with. Fetch the tags (\`fetch-tags: true\`).`,
      );
    }
    annotation(
      "notice",
      "No earlier release tag, so there is no API to compare with.",
    );
    return;
  }
  const findings: Finding[] = [];
  const failures: string[] = [];

  const baseOpenApi = fileAt(baseTag, openApiFile);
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

  const toolsBeforeTheToolList = mcpToolsOfReleasesBeforeTheToolList[baseTag];
  const baseTools =
    fileAt(baseTag, mcpToolsFile) ??
    (toolsBeforeTheToolList === undefined
      ? undefined
      : workingTreeFile(toolsBeforeTheToolList));
  if (baseTools === undefined) {
    failures.push(
      `${baseTag} has no ${mcpToolsFile}, so the MCP tools cannot be compared.`,
    );
  } else {
    findings.push(
      ...mcpToolBreakingChanges(
        baseTools as McpToolList,
        workingTreeFile(mcpToolsFile) as McpToolList,
      ),
    );
  }

  const { breaking, applied, expired, matchingNothing } = judged(
    findings,
    existsSync(join(repository, acknowledgedFile))
      ? acknowledgementsIn(workingTreeFile(acknowledgedFile))
      : [],
    baseTag,
  );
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
      `Breaking API changes since ${baseTag}. Only an item that ${baseTag} marks deprecated may be removed. See docs/api-stability.md.\n${failures.map((failure) => `  ${failure}\n`).join("")}`,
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

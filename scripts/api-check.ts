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

const breakingChangesOasdiffRanksBelowError = [
  "request-parameter-removed",
  "request-parameter-property-removed",
  "request-property-removed",
  "response-optional-property-removed",
  "response-property-enum-value-removed",
  "response-non-success-status-removed",
];

const additiveChangesOasdiffRanksAsError = [
  "response-property-enum-value-added",
];

const oasdiffSeverityLevels = [
  ...breakingChangesOasdiffRanksBelowError.map((id) => `${id} err`),
  ...additiveChangesOasdiffRanksAsError.map((id) => `${id} info`),
]
  .map((line) => `${line}\n`)
  .join("");

const oasdiffErrorLevel = 3;

const repository = fileURLToPath(new URL("..", import.meta.url));
const openApiFile = "packages/schema/openapi.json";
const mcpToolsFile = "packages/mcp/tools.json";
const acknowledgedFile = "packages/schema/api-breaking-acknowledged.json";

export type OpenApiFinding = {
  id: string;
  operation: string;
  path: string;
  text: string;
};

export type Acknowledged = OpenApiFinding & { baseTag: string };

type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
    "resolay",
  );
  const tarball = join(
    cache,
    `oasdiff_${oasdiffVersion}_${archive.name}.tar.gz`,
  );
  if (!existsSync(tarball) || sha256Of(tarball) !== archive.sha256) {
    mkdirSync(cache, { recursive: true });
    const download = join(directory, "oasdiff.tar.gz");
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
        download,
        `https://github.com/oasdiff/oasdiff/releases/download/v${oasdiffVersion}/oasdiff_${oasdiffVersion}_${archive.name}.tar.gz`,
      ],
      { stdio: "inherit" },
    );
    const sha256 = sha256Of(download);
    if (sha256 !== archive.sha256) {
      throw new Error(
        `The downloaded oasdiff archive has SHA-256 ${sha256}, not the pinned ${archive.sha256}.`,
      );
    }
    copyFileSync(download, `${tarball}.${process.pid}`);
    renameSync(`${tarball}.${process.pid}`, tarball);
  }
  execFileSync("tar", ["-xzf", tarball, "-C", directory, "oasdiff"]);
  return join(directory, "oasdiff");
}

function withoutDeprecatedPropertiesTheHeadRemoved(
  base: Json,
  head: Json | undefined,
): Json {
  if (Array.isArray(base)) {
    const headItems = Array.isArray(head) ? head : [];
    return base.map((item, index) =>
      withoutDeprecatedPropertiesTheHeadRemoved(item, headItems[index]),
    );
  }
  if (!isObject(base)) return base;
  const headObject = isObject(head) ? head : undefined;
  const headProperties = headObject?.properties;
  const removed =
    isObject(base.properties) && isObject(headProperties)
      ? Object.entries(base.properties).flatMap(([name, property]) =>
          isObject(property) &&
          property.deprecated === true &&
          !(name in headProperties)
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
                  isObject(headProperties) ? headProperties[name] : undefined,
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
      return [
        key,
        withoutDeprecatedPropertiesTheHeadRemoved(value, headObject?.[key]),
      ];
    }),
  );
}

export function openApiBreakingChanges(
  base: Json,
  head: Json,
): OpenApiFinding[] {
  const work = mkdtempSync(join(tmpdir(), "resolay-api-check-"));
  try {
    const oasdiff = oasdiffOnPath() ?? pinnedOasdiffExtractedInto(work);
    const basePath = join(work, "base.json");
    const headPath = join(work, "head.json");
    const levelsPath = join(work, "severity-levels.txt");
    writeFileSync(
      basePath,
      JSON.stringify(withoutDeprecatedPropertiesTheHeadRemoved(base, head)),
    );
    writeFileSync(headPath, JSON.stringify(head));
    writeFileSync(levelsPath, oasdiffSeverityLevels);
    const { status, stdout, stderr } = spawnSync(
      oasdiff,
      [
        "breaking",
        "--fail-on",
        "ERR",
        "--format",
        "json",
        "--allow-external-refs=false",
        "--severity-levels",
        levelsPath,
        basePath,
        headPath,
      ],
      { encoding: "utf8", cwd: work },
    );
    if (status !== 0 && status !== 1) {
      throw new Error(`oasdiff exited with status ${status}: ${stderr}`);
    }
    const findings = JSON.parse(stdout) as (OpenApiFinding & {
      level: number;
    })[];
    return findings
      .filter(({ level }) => level >= oasdiffErrorLevel)
      .map(({ id, operation, path, text }) => ({ id, operation, path, text }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function sameFinding(a: OpenApiFinding, b: OpenApiFinding): boolean {
  return (
    a.id === b.id &&
    a.operation === b.operation &&
    a.path === b.path &&
    a.text === b.text
  );
}

export function unacknowledged(
  findings: OpenApiFinding[],
  acknowledged: Acknowledged[],
  baseTag: string,
): { breaking: OpenApiFinding[]; acknowledgedButAbsent: Acknowledged[] } {
  const current = acknowledged.filter((entry) => entry.baseTag === baseTag);
  return {
    breaking: findings.filter(
      (finding) => !current.some((entry) => sameFinding(entry, finding)),
    ),
    acknowledgedButAbsent: current.filter(
      (entry) => !findings.some((finding) => sameFinding(entry, finding)),
    ),
  };
}

type McpTool = {
  name: string;
  deprecated?: boolean;
  inputSchema: {
    properties?: Record<string, { deprecated?: boolean }>;
    required?: string[];
  };
};

export type McpToolList = { tools: McpTool[] };

export function mcpToolBreakingChanges(
  base: McpToolList,
  head: McpToolList,
): string[] {
  return base.tools.flatMap((baseTool) => {
    const headTool = head.tools.find(({ name }) => name === baseTool.name);
    if (headTool === undefined) {
      return baseTool.deprecated === true
        ? []
        : [`removed the tool \`${baseTool.name}\` without deprecation`];
    }
    const baseParameters = baseTool.inputSchema.properties ?? {};
    const headParameters = headTool.inputSchema.properties ?? {};
    const baseRequired = baseTool.inputSchema.required ?? [];
    return [
      ...Object.entries(baseParameters)
        .filter(
          ([name, parameter]) =>
            !Object.hasOwn(headParameters, name) &&
            parameter.deprecated !== true,
        )
        .map(
          ([name]) =>
            `removed the parameter \`${name}\` of the tool \`${baseTool.name}\` without deprecation`,
        ),
      ...(headTool.inputSchema.required ?? [])
        .filter((name) => !baseRequired.includes(name))
        .map((name) =>
          Object.hasOwn(baseParameters, name)
            ? `the parameter \`${name}\` of the tool \`${baseTool.name}\` became required`
            : `added the required parameter \`${name}\` to the tool \`${baseTool.name}\``,
        ),
    ];
  });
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

function notice(message: string): void {
  process.stdout.write(
    process.env.GITHUB_ACTIONS === "true"
      ? `::notice::${message}\n`
      : `${message}\n`,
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

function main(): void {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
    throw new Error(
      "The API check needs the full history and its tags to find the previous release. Run `git fetch --unshallow --tags`.",
    );
  }
  const baseTag = previousReleaseTag(
    lines(git("tag", "--merged", "HEAD")),
    lines(git("tag", "--points-at", "HEAD")),
  );
  if (baseTag === undefined) {
    notice("No earlier release tag, so there is no API to compare with.");
    return;
  }
  const failures: string[] = [];

  const baseOpenApi = fileAt(baseTag, openApiFile);
  if (baseOpenApi === undefined) {
    notice(`${baseTag} has no ${openApiFile}, so it is not compared.`);
  } else {
    const { breaking, acknowledgedButAbsent } = unacknowledged(
      openApiBreakingChanges(baseOpenApi, workingTreeFile(openApiFile)),
      (existsSync(join(repository, acknowledgedFile))
        ? workingTreeFile(acknowledgedFile)
        : []) as Acknowledged[],
      baseTag,
    );
    failures.push(
      ...breaking.map(
        ({ id, operation, path, text }) =>
          `${openApiFile}: ${operation} ${path}: ${text} (${id})`,
      ),
      ...acknowledgedButAbsent.map(
        ({ id, operation, path, text }) =>
          `${acknowledgedFile}: no longer found, remove the entry: ${operation} ${path}: ${text} (${id})`,
      ),
    );
  }

  const baseTools = fileAt(baseTag, mcpToolsFile);
  if (baseTools === undefined) {
    notice(`${baseTag} has no ${mcpToolsFile}, so it is not compared.`);
  } else {
    failures.push(
      ...mcpToolBreakingChanges(
        baseTools as McpToolList,
        workingTreeFile(mcpToolsFile) as McpToolList,
      ).map((text) => `${mcpToolsFile}: ${text}`),
    );
  }

  if (failures.length === 0) {
    process.stdout.write(`No breaking API change since ${baseTag}.\n`);
    return;
  }
  process.stderr.write(
    `Breaking API changes since ${baseTag}. Only an item that ${baseTag} marks deprecated may be removed. See docs/api-stability.md.\n${failures.map((failure) => `  ${failure}\n`).join("")}`,
  );
  process.exitCode = 1;
}

if (import.meta.main) main();

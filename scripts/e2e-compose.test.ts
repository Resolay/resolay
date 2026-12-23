import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

type Mount = string | { type?: string; source?: string; target?: string };

type Service = {
  image?: string;
  environment?: Record<string, string>;
  healthcheck?: { test?: string[] };
  depends_on?: Record<string, { condition?: string }>;
  volumes?: Mount[];
  init?: boolean;
  shm_size?: string;
  cpus?: string;
  mem_limit?: string;
  pids_limit?: string;
};

type ComposeFile = {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
};

function repositoryFile(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function composeFile(): ComposeFile {
  return parse(repositoryFile("docker/compose.e2e.yaml"));
}

function service(name: string): Service {
  const found = composeFile().services[name];
  if (found === undefined) throw new Error(`no service ${name}`);
  return found;
}

function mountEnds(mount: Mount): { source: string; target: string } {
  if (typeof mount !== "string") {
    return { source: mount.source ?? "", target: mount.target ?? "" };
  }
  const [source = "", target = ""] = mount.includes(":")
    ? mount.split(":")
    : ["", mount];
  return { source, target };
}

test("the stack is the postgres and runner services and nothing else", () => {
  expect(Object.keys(composeFile().services).sort()).toEqual([
    "postgres",
    "runner",
  ]);
});

test("no service joins a host namespace, runs privileged, adds a capability or a device, or loosens its security profile", () => {
  const forbidden = [
    "pid",
    "ipc",
    "network_mode",
    "userns_mode",
    "cgroup",
    "cgroup_parent",
    "privileged",
    "cap_add",
    "devices",
    "security_opt",
    "volumes_from",
  ];
  for (const [name, each] of Object.entries(composeFile().services)) {
    expect(
      forbidden.filter((key) => key in each),
      name,
    ).toEqual([]);
  }
});

test("no service publishes a port on the host", () => {
  for (const [name, each] of Object.entries(composeFile().services)) {
    expect(each, name).not.toHaveProperty("ports");
  }
});

test("every mount is a volume of the stack itself, so no host path, socket or /proc reaches a container", () => {
  const { services, volumes = {} } = composeFile();
  const mounts = Object.values(services).flatMap((each) =>
    (each.volumes ?? []).map(mountEnds),
  );
  expect(mounts.map(({ source }) => source)).toEqual(
    mounts.map(() => expect.toBeOneOf(Object.keys(volumes))),
  );
  expect(
    mounts.filter(({ target }) =>
      /^\/(proc|sys|dev|run|var\/run)(\/|$)/.test(target),
    ),
  ).toEqual([]);
  expect(repositoryFile("docker/compose.e2e.yaml")).not.toMatch(/sock/);
});

test.for([
  ["postgres", "RESOLAY_E2E_POSTGRES"],
  ["runner", "RESOLAY_E2E_RUNNER"],
] as const)(
  "%s takes its CPU, memory and PID limits from %s_CPUS, _MEMORY and _PIDS, each with a default",
  ([name, prefix]) => {
    const { cpus, mem_limit, pids_limit } = service(name);
    expect(cpus).toMatch(
      new RegExp(`^\\$\\{${prefix}_CPUS:-\\d+(\\.\\d+)?\\}$`),
    );
    expect(mem_limit).toMatch(
      new RegExp(`^\\$\\{${prefix}_MEMORY:-\\d+[mg]\\}$`),
    );
    expect(pids_limit).toMatch(new RegExp(`^\\$\\{${prefix}_PIDS:-\\d+\\}$`));
  },
);

test("postgres is the official image at a pinned major version, with a UTF8 cluster in the C locale", () => {
  const { image, environment = {} } = service("postgres");
  expect(image).toMatch(/^postgres:\d+$/);
  expect(environment.POSTGRES_INITDB_ARGS).toContain("--encoding=UTF8");
  expect(environment.POSTGRES_INITDB_ARGS).toContain("--locale=C");
});

test("postgres reports its health with pg_isready, and the runner starts only once it is healthy", () => {
  expect(service("postgres").healthcheck?.test).toContain("pg_isready");
  expect(service("runner").depends_on).toEqual({
    postgres: { condition: "service_healthy" },
  });
});

test("the runner has an init as PID 1, a /dev/shm of its own size, and the address of the postgres service", () => {
  const { init, shm_size, environment = {} } = service("runner");
  expect(init).toBe(true);
  expect(shm_size).toMatch(/^\$\{RESOLAY_E2E_RUNNER_SHM:-\d+[mg]\}$/);
  expect(new URL(environment.RESOLAY_E2E_POSTGRES_URL ?? "").hostname).toBe(
    "postgres",
  );
});

test("TESTING.md lists every variable that the stack and its script read, each with its default", () => {
  const stackDefaults = Object.fromEntries(
    [
      ...repositoryFile("docker/compose.e2e.yaml").matchAll(
        /\$\{(RESOLAY_E2E_\w+):-([^}]+)\}/g,
      ),
    ].map(([, name, value]) => [name, value]),
  );
  delete stackDefaults.RESOLAY_E2E_RUNNER_IMAGE;
  const documented = Object.fromEntries(
    repositoryFile("TESTING.md")
      .split("\n")
      .filter((line) => line.startsWith("| `RESOLAY_E2E_"))
      .map((line) => line.split("|").map((cell) => cell.trim()))
      .map(([, name = "", value = ""]) => [
        name.replaceAll("`", ""),
        value.replaceAll("`", ""),
      ]),
  );
  expect(documented).toEqual({
    ...stackDefaults,
    RESOLAY_E2E_OUTPUT_DIR: "e2e-compose-output/<project>",
  });
  expect(repositoryFile("scripts/e2e-compose.sh")).toMatch(
    /RESOLAY_E2E_OUTPUT_DIR:=\$repo\/e2e-compose-output\/\$project\}/,
  );
});

test("scripts/e2e-compose.sh uses nothing that bash 3.2 or the tools of macOS lack", () => {
  const script = repositoryFile("scripts/e2e-compose.sh");
  const lacking = {
    'a bare "$@", which bash 3.2 rejects under set -u when it is empty':
      /(?<!\+)"\$@"/,
    "a case-changing expansion": /\$\{[^}]*(\^|,)[^}]*\}/,
    "a builtin of bash 4 or later":
      /\b(mapfile|readarray|coproc|declare -A|local -n|wait -n)\b/,
    "a redirection of bash 4 or later": /&>>|\|&/,
    "a tool that macOS does not ship":
      /(?<!--)\b(setsid|numfmt|timeout|realpath|readlink -f|pgrep|flock)\b/,
    "a GNU long option of a POSIX tool":
      /(?<!docker (image )?)\b(grep|sed|sort|uniq|wc|tr|tee|rm|mkdir|kill|sleep|od) --/,
  };
  expect(
    Object.entries(lacking)
      .filter(([, pattern]) => pattern.test(script))
      .map(([what]) => what),
  ).toEqual([]);
});

test("the runner image ends as a user other than root and starts the web end-to-end suite", () => {
  const dockerfile = repositoryFile("docker/e2e.Dockerfile");
  const users = [...dockerfile.matchAll(/^USER (\S+)$/gm)].map(
    ([, user]) => user,
  );
  expect(users.at(-1)).toBeDefined();
  expect(users.at(-1)).not.toMatch(/^(root|0)(:|$)/);
  expect(dockerfile).toMatch(
    /^ENTRYPOINT \["pnpm", "--filter", "@resolay\/web", "e2e"\]$/m,
  );
});

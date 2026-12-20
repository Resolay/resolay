export type Value = boolean | number | string | null | Value[] | Fields;
export type Fields = { [field: string]: Value };
type Argument = boolean | number | string | null;

export type Step = {
  name: string;
  args: Argument[];
  state: string;
};

export function traceSteps(output: string): Step[] {
  const headers = [
    ...output.matchAll(
      /^State \d+: <([A-Za-z_]\w*)(?:\((.*)\))?(?: line \d+.*| predicate)>\r?$/gm,
    ),
  ];
  const steps: Step[] = [];
  for (const [index, header] of headers.entries()) {
    const name = header[1];
    if (!name) return [];
    try {
      const normalized = (header[2] ?? "").replace(
        /"(?:\\.|[^"\\])*"|\b(?:TRUE|FALSE|Null)\b/g,
        (token) => (token.startsWith('"') ? token : token.toLowerCase()),
      );
      const args = JSON.parse(`[${normalized}]`) as Argument[];
      const start = (header.index ?? 0) + header[0].length;
      const end = headers[index + 1]?.index;
      steps.push({ name, args, state: output.slice(start, end) });
    } catch {
      return [];
    }
  }
  return steps;
}

function parseValue(source: string): Value {
  const tokens =
    source.match(/"(?:\\.|[^"\\])*"|\|->|<<|>>|[[\],]|-?\d+|\w+/g) ?? [];
  let index = 0;
  function expect(token: string) {
    if (tokens[index++] !== token) throw new Error(`Expected ${token}`);
  }
  function read(): Value {
    const token = tokens[index++];
    if (token === "[" || token === "<<") {
      const record = token === "[";
      const close = record ? "]" : ">>";
      const fields: Fields = {};
      const tuple: Value[] = [];
      while (tokens[index] !== close) {
        if (record) {
          const key = tokens[index++];
          if (!key) throw new Error("Missing record key");
          expect("|->");
          fields[key] = read();
        } else {
          tuple.push(read());
        }
        if (tokens[index] !== close) expect(",");
      }
      expect(close);
      return record ? fields : tuple;
    }
    if (token === "TRUE") return true;
    if (token === "FALSE") return false;
    if (token === "Null") return null;
    if (token?.startsWith('"')) return JSON.parse(token);
    if (token && /^-?\d+$/.test(token)) return Number(token);
    throw new Error(`Unexpected value ${token}`);
  }
  const value = read();
  if (index !== tokens.length)
    throw new Error("Trailing tokens in state value");
  return value;
}

export function field(step: Step | undefined, name: string): Value | undefined {
  const assignment = new RegExp(
    `^(?:/\\\\\\s+)?${name} = ([^\\r\\n]+(?:\\r?\\n[ \\t]+[^\\r\\n]+)*)`,
    "m",
  ).exec(step?.state ?? "");
  const source = assignment?.[1];
  if (!source) return undefined;
  try {
    return parseValue(source);
  } catch {
    return undefined;
  }
}

export function at(
  value: Value | undefined,
  ...path: (string | number)[]
): Value | undefined {
  return path.reduce<Value | undefined>((current, key) => {
    if (Array.isArray(current) && typeof key === "number")
      return current.at(key);
    if (current && typeof current === "object" && !Array.isArray(current))
      return current[key];
    return undefined;
  }, value);
}

export function tuple(value: Value | undefined): Value[] {
  return Array.isArray(value) ? value : [];
}

export type Evidence = {
  description: string;
  matches: (last: Step, before: Step, steps: Step[]) => boolean;
};

export function valueIs(
  name: string,
  expected: Value,
  ...path: (string | number)[]
): Evidence {
  return {
    description: `${[name, ...path].join(".")} = ${JSON.stringify(expected)}`,
    matches: (last) =>
      JSON.stringify(at(field(last, name), ...path)) ===
      JSON.stringify(expected),
  };
}

export function orderedCalls(
  trace: readonly string[],
  steps: readonly Step[],
): boolean {
  let matched = 0;
  for (const { name, args } of steps) {
    const call = trace[matched];
    if (!call) break;
    const open = call.indexOf("(");
    if (open === -1) {
      if (name === call && args.length === 0) matched += 1;
      continue;
    }
    const expected = call.slice(open + 1, -1).split(",");
    if (
      name === call.slice(0, open) &&
      args.length === expected.length &&
      expected.every(
        (arg, index) => arg === "*" || arg === JSON.stringify(args[index]),
      )
    )
      matched += 1;
  }
  return matched === trace.length;
}

export function formatCall({ name, args }: Step): string {
  return args.length === 0
    ? name
    : `${name}(${args.map((arg) => JSON.stringify(arg)).join(",")})`;
}

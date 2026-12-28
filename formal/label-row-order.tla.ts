const mutation = {};
const options = { reverseConversion: false, ...mutation };

type Writer = "assign" | "convert";
const held: (Writer | null)[] = [null, null];
const done = { assign: false, convert: false };

export const advance = (writer: Writer) => {
  if (done[writer]) return;
  const first = writer === "convert" && options.reverseConversion ? 1 : 0;
  if (held[first] === null) held[first] = writer;
  else if (held[first] === writer && held[1 - first] === null) {
    done[writer] = true;
    held[first] = null;
  }
};

export const noDeadlock = () => held[0] === null || held[1] === null;

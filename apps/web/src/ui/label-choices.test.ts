import { Label } from "@resolay/schema";
import { expect, test } from "vitest";
import { toggledLabel } from "./label-choices.tsx";

function label(n: number, name: string, grouped = false) {
  return Label.parse({
    id: `01938f3e-0000-7000-8000-00000000000${n}`,
    groupId: grouped ? "01938f3e-0000-7000-8000-000000000010" : null,
    projectId: null,
    name,
    color: "#82868e",
  });
}

test("adding a label keeps saved IDs outside the menu and replaces only a known sibling", () => {
  const unknown = label(1, "Lighting", true);
  const sibling = label(2, "Sound", true);
  const grouped = label(3, "Stage", true);
  const ungrouped = label(4, "Door");
  const labels = [sibling, grouped, ungrouped];
  const saved = [unknown.id, sibling.id];
  expect(toggledLabel(saved, grouped, labels)).toEqual([
    unknown.id,
    grouped.id,
  ]);
  expect(toggledLabel(saved, ungrouped, labels)).toEqual([
    ...saved,
    ungrouped.id,
  ]);
});

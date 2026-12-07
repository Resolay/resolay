export type Snapshot = { version: number; description: string };

export type DescriptionDraft = {
  base: Snapshot;
  saved: string;
  conflict: Snapshot | null;
};

export type Normalize = (markdown: string) => string;

export function startDraft(
  snapshot: Snapshot,
  normalize: Normalize,
): DescriptionDraft {
  return {
    base: snapshot,
    saved: normalize(snapshot.description),
    conflict: null,
  };
}

export function savedAs(task: Snapshot, sent: string): DescriptionDraft {
  return { base: task, saved: sent, conflict: null };
}

export type SnapshotOutcome =
  | { kind: "unchanged"; draft: DescriptionDraft }
  | { kind: "replace-editor"; draft: DescriptionDraft; markdown: string };

export function receiveSnapshot(
  draft: DescriptionDraft,
  snapshot: Snapshot,
  editorText: string,
  normalize: Normalize,
): SnapshotOutcome {
  if (snapshot.version <= draft.base.version) {
    return { kind: "unchanged", draft };
  }
  if (snapshot.description === draft.base.description) {
    return { kind: "unchanged", draft: { ...draft, base: snapshot } };
  }
  if (editorText === draft.saved && draft.conflict === null) {
    return {
      kind: "replace-editor",
      draft: startDraft(snapshot, normalize),
      markdown: snapshot.description,
    };
  }
  return { kind: "unchanged", draft: { ...draft, conflict: snapshot } };
}

export type Save = { ifMatch: string; description: string };

export function pendingSave(
  draft: DescriptionDraft,
  editorText: string,
): Save | null {
  if (draft.conflict !== null || editorText === draft.saved) return null;
  return { ifMatch: `"${draft.base.version}"`, description: editorText };
}

export function preconditionFailed(
  draft: DescriptionDraft,
  latest: Snapshot,
  editorText: string,
  normalize: Normalize,
): DescriptionDraft {
  if (
    latest.description === editorText ||
    normalize(latest.description) === editorText
  ) {
    return savedAs(latest, editorText);
  }
  return latest.description === draft.base.description
    ? { ...draft, base: latest }
    : { ...draft, conflict: latest };
}

export function keepMine(
  draft: DescriptionDraft,
  normalize: Normalize,
): DescriptionDraft {
  return draft.conflict === null
    ? draft
    : startDraft(draft.conflict, normalize);
}

export function takeNewer(
  draft: DescriptionDraft,
  normalize: Normalize,
): DescriptionDraft {
  return draft.conflict === null
    ? draft
    : startDraft(draft.conflict, normalize);
}

import {
  type IdentityFixture,
  type IdentityRow,
  identityFixtureRows,
  readManifest,
} from "./upgrade-common.ts";

const uuidForm =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(what: string, value: string): string {
  if (!uuidForm.test(value)) {
    throw new Error(
      `The fixture's ${what} ${JSON.stringify(value)} is not a UUID.`,
    );
  }
  return value;
}

function constantRow(
  which: "earlier" | "later",
  row: IdentityRow,
): IdentityRow {
  const constant = identityFixtureRows[which];
  if (
    row.id !== constant.id ||
    row.subject !== constant.subject ||
    row.linkedAt !== constant.linkedAt
  ) {
    throw new Error(
      `The fixture's ${which} identity ${JSON.stringify(row)} is not the constant row ${JSON.stringify(constant)}.`,
    );
  }
  return constant;
}

export function identityFixtureSql(fixture: IdentityFixture): string {
  const providerId = uuid("provider ID", fixture.providerId);
  const userId = uuid("user ID", fixture.userId);
  const earlier = constantRow("earlier", fixture.earlier);
  const later = constantRow("later", fixture.later);
  const values = (marks: readonly string[]) =>
    [earlier, later]
      .map(
        (row, index) =>
          `('${uuid("identity ID", row.id)}', '${userId}', '${providerId}', '${row.subject}', '${row.linkedAt}'${marks[index] ?? ""})`,
      )
      .join(",\n        ");
  const flagsPreservedWhenMigrationAlreadyApplied = [", false", ", true"];
  return `DO $upgrade_identity_fixture$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = ANY (current_schemas(false))
      AND table_name = 'user_identity'
      AND column_name = 'predates_one_per_provider'
  ) THEN
    EXECUTE $insert_marked$
      INSERT INTO user_identity (id, user_id, provider_id, subject, linked_at, predates_one_per_provider)
      VALUES
        ${values(flagsPreservedWhenMigrationAlreadyApplied)}
    $insert_marked$;
  ELSE
    INSERT INTO user_identity (id, user_id, provider_id, subject, linked_at)
    VALUES
        ${values([])};
  END IF;
END
$upgrade_identity_fixture$;
`;
}

function main(): void {
  const manifestPath = process.env.UPGRADE_MANIFEST;
  if (!manifestPath) throw new Error("Set UPGRADE_MANIFEST.");
  const { identityFixture } = readManifest(manifestPath);
  if (!identityFixture) {
    throw new Error(
      `The manifest at ${manifestPath} has no identity fixture, so the seed did not run its identity providers section.`,
    );
  }
  process.stdout.write(identityFixtureSql(identityFixture));
}

if (import.meta.main) main();

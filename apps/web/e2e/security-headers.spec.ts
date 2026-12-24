import { oauthDecisionRoute } from "@resolay/schema";
import { serverUrl } from "./instance.ts";
import { testClient } from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

test("the main pages run without a content policy violation, and the form of the consent page posts with the server's origin", async ({
  page,
}) => {
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text())) {
      violations.push(`${page.url()}: ${message.text()}`);
    }
  });
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  for (const [path, heading] of [
    ["/my-tasks/assigned", "My tasks"],
    ["/inbox", "Inbox"],
    ["/activity", "Activity"],
    [`/teams/${project.key}`, project.name],
    ["/settings/account/security", "Security & access"],
  ] as const) {
    const response = await page.goto(path);
    expect
      .soft(response?.headers()["content-security-policy"], path)
      .toContain("script-src 'self'");
    await expect
      .soft(page.getByRole("heading", { name: heading, level: 1 }))
      .toBeVisible();
  }
  expect.soft(violations).toEqual([]);

  const client = await testClient("Test client");
  try {
    await page.context().unrouteAll();
    const decision = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === oauthDecisionRoute.path,
    );
    const [tokens, posted] = await Promise.all([
      client.connect(page),
      decision.then((request) => request.allHeaders()),
    ]);
    expect.soft(posted.origin).toBe(serverUrl.origin);
    expect.soft(tokens.scope).toBe("read write");
  } finally {
    client.close();
  }
  expect(violations).toEqual([]);
});

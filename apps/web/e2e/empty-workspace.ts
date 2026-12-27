import { setupRoute } from "@resolay/schema";
import { admin, setupToken, workspaceName } from "./instance.ts";
import { fromTheApp } from "./people.ts";
import { claimPort, startInstance } from "./start-instance.ts";
import { test as base, type Page } from "./test.ts";

type Fixture = { emptyWorkspace: { page: Page; url: URL } };

export const test: ReturnType<typeof base.extend<Fixture>> =
  base.extend<Fixture>({
    emptyWorkspace: async ({ browser }, use) => {
      const port = await claimPort(0);
      const url = new URL(`http://127.0.0.1:${port}`);
      const instance = await startInstance({
        port,
        publicUrl: url,
        setupToken,
      });
      try {
        await fromTheApp(undefined, url).request(setupRoute, {
          body: { token: setupToken, workspaceName, admin },
        });
        const page = await browser.newPage({ baseURL: url.origin });
        await use({ page, url });
        await page.close();
      } finally {
        await instance.stop();
      }
    },
  });

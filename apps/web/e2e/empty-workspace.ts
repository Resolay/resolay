import { setupRoute } from "@resolay/schema";
import { admin, setupToken, workspaceName } from "./instance.ts";
import { fromTheApp } from "./people.ts";
import { claimPort, type Instance, startInstance } from "./start-instance.ts";
import { test as base, fromItsOwnAddress, type Page } from "./test.ts";

type Fixture = {
  emptyInstance: Instance;
  emptyWorkspace: { page: Page; url: URL };
};

export const test: ReturnType<typeof base.extend<Fixture>> =
  base.extend<Fixture>({
    emptyInstance: async ({ browserName: _browserName }, use) => {
      const port = await claimPort(0);
      const url = new URL(`http://127.0.0.1:${port}`);
      const app = await startInstance({ port, publicUrl: url, setupToken });
      try {
        await fromTheApp(undefined, url).request(setupRoute, {
          body: { token: setupToken, workspaceName, admin },
        });
        await use(app);
      } finally {
        await app.stop();
      }
    },
    emptyWorkspace: async ({ browser, emptyInstance }, use) => {
      const url = emptyInstance.listenUrl;
      const page = await browser.newPage({ baseURL: url.origin });
      await fromItsOwnAddress(page.context());
      await use({ page, url });
      await page.close();
    },
  });

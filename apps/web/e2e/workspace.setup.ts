import { instanceRoute, meRoute, setupRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { resetTwoFactorFromTheShell } from "./break-glass.ts";
import {
  admin,
  setupToken,
  workspaceName,
  workspaceSetupLock,
} from "./instance.ts";
import { fromTheApp } from "./people.ts";
import { expect, test as setup } from "./test.ts";

setup.describe.configure({ lock: workspaceSetupLock });

async function signsInWithThePassword(): Promise<boolean> {
  try {
    await signedInApi(admin);
    return true;
  } catch (error) {
    if (isProblem(error, "totp-required")) return false;
    throw error;
  }
}

setup(
  "the workspace and its first admin exist, set up here unless the first-run tests did it, and the admin signs in with the password alone",
  async () => {
    const app = fromTheApp();
    if (!(await app.request(instanceRoute)).setupComplete) {
      const { email, handle, displayName, password } = admin;
      await app.request(setupRoute, {
        body: {
          token: setupToken,
          workspaceName,
          admin: { email, handle, displayName, password },
        },
      });
    }
    if (!(await signsInWithThePassword())) {
      await resetTwoFactorFromTheShell(admin.email);
    }
    const me = await (await signedInApi(admin)).request(meRoute);
    expect(me).toMatchObject({ email: admin.email, role: "admin" });
  },
);

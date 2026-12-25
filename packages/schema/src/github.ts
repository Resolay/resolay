import { createRoute, z } from "@hono/zod-openapi";
import { authenticated, sessionOnly, unauthenticatedResponse } from "./auth.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ownerOnlyResponse } from "./users.ts";

export const GitHubRepository = z
  .object({
    id: z.number().int().openapi({ description: "GitHub's repository ID." }),
    owner: z.string(),
    name: z.string(),
    private: z.boolean(),
  })
  .openapi("GitHubRepository");

export const GitHubConnection = z
  .object({
    appId: z.number().int(),
    slug: z.string().openapi({
      description:
        "The app's name in GitHub addresses. Install it at `https://github.com/apps/{slug}/installations/new`.",
    }),
    account: z.string().openapi({
      description:
        "The login of the GitHub account that owns the app, as of the last list. Only its installation is used.",
    }),
    installed: z.boolean().openapi({
      description:
        "Whether the last list found the app installed on `account`.",
    }),
    listedAt: z.iso.datetime().nullable().openapi({
      description:
        "When the last list that GitHub answered began. Null before the first one.",
    }),
    lastDeliveryAt: z.iso.datetime().nullable().default(null).openapi({
      description:
        "When the last webhook delivery with a valid signature came, up to a minute late. Null before the first one.",
    }),
    repositories: z.array(GitHubRepository).openapi({
      description:
        "The repositories of the last list, with owner and name in lower case.",
    }),
  })
  .openapi("GitHubConnection");
export type GitHubConnection = z.infer<typeof GitHubConnection>;

export const CreateGitHubManifest = z
  .strictObject({
    organization: z
      .string()
      .regex(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i)
      .optional()
      .openapi({
        description:
          "The GitHub organization that will own the app. Leave it out for a personal account.",
      }),
  })
  .openapi("CreateGitHubManifest");

export const GitHubManifest = z
  .object({
    url: z.url().openapi({
      description:
        "Where the browser posts a form with the field `manifest`. It carries `state`.",
    }),
    manifest: z.string().openapi({ description: "The form field, as JSON." }),
    state: z.string().openapi({
      description:
        "GitHub hands it back with the `code`. It is valid for one hour in this browser session.",
    }),
  })
  .openapi("GitHubManifest");

export const ConnectGitHub = z
  .strictObject({
    code: z.string().regex(/^[\w-]{1,200}$/),
    state: z.string().min(1).max(1000),
  })
  .openapi("ConnectGitHub");

export const ReplaceGitHubPrivateKey = z
  .strictObject({
    privateKey: z.string().min(1).max(10_000).openapi({
      description: "A private key that GitHub generated for the app, as PEM.",
    }),
  })
  .openapi("ReplaceGitHubPrivateKey");

const connectionPath = "/api/v1/admin/github/connection";
const connectionBody = {
  content: { "application/json": { schema: GitHubConnection } },
};
const body = <Schema extends z.ZodType>(schema: Schema) => ({
  body: { required: true, content: { "application/json": { schema } } },
});
const refusals = {
  401: unauthenticatedResponse,
  403: problemResponse(
    "The caller is not a workspace owner (`workspace-owner-required`), used a token instead of a session, or the origin does not match.",
  ),
};
const notConnectedResponse = problemResponse("GitHub is not connected.");
const refusedResponse = (what: string) =>
  problemResponse(`github-refused: GitHub did not accept the ${what}.`);
const unavailableResponse = problemResponse("GitHub could not be reached.");

export const createGitHubManifestRoute = createRoute({
  method: "post",
  path: "/api/v1/admin/github/manifest",
  operationId: "createGitHubManifest",
  security: sessionOnly,
  request: body(CreateGitHubManifest),
  responses: {
    200: {
      description:
        "The form that creates a GitHub App for this server, which only reads pull requests, checks and commit statuses.",
      content: { "application/json": { schema: GitHubManifest } },
    },
    400: validationResponse,
    ...refusals,
  },
});

export const connectGitHubRoute = createRoute({
  method: "post",
  path: connectionPath,
  operationId: "connectGitHub",
  security: sessionOnly,
  request: body(ConnectGitHub),
  responses: {
    201: { description: "The stored connection.", ...connectionBody },
    400: problemResponse(
      "validation: the request failed validation. github-state-invalid: `state` was made for another browser session or more than an hour ago.",
    ),
    ...refusals,
    409: problemResponse(
      "github-already-connected: the server has a connection.",
    ),
    422: refusedResponse("code"),
    502: unavailableResponse,
  },
});

export const getGitHubConnectionRoute = createRoute({
  method: "get",
  path: connectionPath,
  operationId: "getGitHubConnection",
  security: authenticated,
  responses: {
    200: {
      description:
        "The connection, after a new list of the app's repositories. A list younger than 30 seconds is answered as it is, and the last list stays when GitHub does not answer.",
      ...connectionBody,
    },
    401: unauthenticatedResponse,
    403: ownerOnlyResponse,
    404: notConnectedResponse,
  },
});

export const replaceGitHubPrivateKeyRoute = createRoute({
  method: "put",
  path: `${connectionPath}/private-key`,
  operationId: "replaceGitHubPrivateKey",
  security: sessionOnly,
  request: body(ReplaceGitHubPrivateKey),
  responses: {
    204: { description: "The key is stored. The old one is no longer used." },
    400: validationResponse,
    ...refusals,
    404: notConnectedResponse,
    422: refusedResponse("key for the connected app"),
    502: unavailableResponse,
  },
});

export const replaceGitHubWebhookSecretRoute = createRoute({
  method: "post",
  path: `${connectionPath}/webhook-secret`,
  operationId: "replaceGitHubWebhookSecret",
  security: sessionOnly,
  responses: {
    204: {
      description:
        "GitHub has a new webhook secret, and the address of this server's webhook. The server accepts the old secret for one more hour. After any other answer the old secret stays valid, and the request can be sent again.",
    },
    ...refusals,
    404: notConnectedResponse,
    422: refusedResponse(
      "app's key, or the server cannot open it. With `detail`, GitHub refused to change the webhook for a reason other than the key",
    ),
    502: unavailableResponse,
  },
});

export const disconnectGitHubRoute = createRoute({
  method: "delete",
  path: connectionPath,
  operationId: "disconnectGitHub",
  security: sessionOnly,
  responses: {
    204: {
      description:
        "The server holds no key, secret or repository of GitHub. The app itself stays on GitHub.",
    },
    ...refusals,
  },
});

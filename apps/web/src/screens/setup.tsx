import { setupRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, startSession } from "../api.ts";
import { fieldErrors, textOf, tokenInHash } from "../forms.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";

export function SetupScreen() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const tokenFromLink = useLocation({
    select: (location) => tokenInHash(location.hash),
  });
  const [askForToken, setAskForToken] = useState(tokenFromLink === null);
  const setup = useMutation({
    mutationFn: (form: FormData) =>
      api.request(setupRoute, {
        body: {
          token: askForToken ? textOf(form, "token") : (tokenFromLink ?? ""),
          workspaceName: textOf(form, "workspaceName"),
          admin: {
            displayName: textOf(form, "displayName"),
            handle: textOf(form, "handle"),
            email: textOf(form, "email"),
            password: textOf(form, "password"),
          },
        },
      }),
    onError: (error) => {
      if (isProblem(error, "invalid-setup-token")) setAskForToken(true);
    },
    onSuccess: async (user) => {
      startSession(queryClient, user);
      await navigate({ to: "/" });
    },
  });
  const errors = fieldErrors(setup.error);

  return (
    <AuthCard
      title="Set up Resolay"
      description="Name your workspace and create its first admin. This admin signs in with a password. Once an identity provider is enabled, admins use a password only during break-glass."
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setup.mutate(new FormData(event.currentTarget));
        }}
      >
        {askForToken ? (
          <TextField
            label="Setup token"
            name="token"
            required
            autoComplete="off"
            hint="The server prints it on start, or it is the value of RESOLAY_SETUP_TOKEN."
            error={errors.get("/token")}
          />
        ) : null}
        <TextField
          label="Workspace name"
          name="workspaceName"
          required
          maxLength={100}
          autoComplete="organization"
          error={errors.get("/workspaceName")}
        />
        <TextField
          label="Your name"
          name="displayName"
          required
          maxLength={100}
          autoComplete="name"
          error={errors.get("/admin/displayName")}
        />
        <TextField
          label="Handle"
          name="handle"
          required
          autoComplete="username"
          hint="Lowercase letters, digits, hyphens, and underscores."
          error={errors.get("/admin/handle")}
        />
        <TextField
          label="Email"
          name="email"
          type="email"
          required
          autoComplete="email"
          error={errors.get("/admin/email")}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          required
          minLength={12}
          autoComplete="new-password"
          hint="At least 12 characters."
          error={errors.get("/admin/password")}
        />
        {isProblem(setup.error, "not-found") ? (
          <FormAlert>
            This workspace is already set up.{" "}
            <Link to="/sign-in" className="font-medium underline">
              Sign in
            </Link>
          </FormAlert>
        ) : (
          <ErrorAlert error={setup.error} />
        )}
        <Button type="submit" variant="primary" disabled={setup.isPending}>
          Create workspace
        </Button>
      </form>
    </AuthCard>
  );
}

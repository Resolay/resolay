import { setupRoute, startTotpEnrollmentRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api } from "../api.ts";
import { fieldErrors, textOf, tokenInHash } from "../forms.ts";
import { startOverInEveryTab } from "../session-tabs.ts";
import type { Enrollment } from "../two-factor.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";
import {
  EnrollmentFlow,
  type Heading,
  recoveryCodesHeading,
  useTwoFactorHold,
} from "../ui/two-factor.tsx";

export function SetupScreen() {
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  return enrollment === null ? (
    <CreateWorkspace onCreated={setEnrollment} />
  ) : (
    <AdminTwoFactor enrollment={enrollment} onChange={setEnrollment} />
  );
}

async function enrollmentStartedWith(password: string): Promise<Enrollment> {
  try {
    const enrollment = await api.request(startTotpEnrollmentRoute, {
      body: { password },
    });
    return { step: "confirm", enrollment };
  } catch (error) {
    return {
      step: isProblem(error, "totp-enabled") ? "already-on" : "password",
    };
  }
}

function CreateWorkspace({
  onCreated,
}: {
  onCreated: (enrollment: Enrollment) => void;
}) {
  const tokenFromLink = useLocation({
    select: (location) => tokenInHash(location.hash),
  });
  const [askForToken, setAskForToken] = useState(tokenFromLink === null);
  const submitted = useRef(false);
  const setup = useMutation({
    gcTime: 0,
    onSettled: () => {
      submitted.current = false;
    },
    mutationFn: async (form: FormData): Promise<Enrollment> => {
      const password = textOf(form, "password");
      await api.request(setupRoute, {
        body: {
          token: askForToken ? textOf(form, "token") : (tokenFromLink ?? ""),
          workspaceName: textOf(form, "workspaceName"),
          admin: {
            displayName: textOf(form, "displayName"),
            handle: textOf(form, "handle"),
            email: textOf(form, "email"),
            password,
          },
        },
      });
      return enrollmentStartedWith(password);
    },
    onError: (error) => {
      if (isProblem(error, "invalid-setup-token")) setAskForToken(true);
    },
    onSuccess: onCreated,
  });
  const errors = fieldErrors(setup.error);

  return (
    <AuthCard
      title="Set up Resolay"
      description="Name your workspace and create its first admin. This admin signs in with a password."
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (submitted.current) return;
          submitted.current = true;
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

const setUpTwoFactorHeading: Heading = {
  title: "Set up two-factor authentication",
  description:
    "The first admin signs in with a password and a code from an authenticator app.",
};

function AdminTwoFactor({
  enrollment,
  onChange,
}: {
  enrollment: Enrollment;
  onChange: (next: Enrollment) => void;
}) {
  const hold = useTwoFactorHold();
  const enterTheApp = () => startOverInEveryTab("/");
  return (
    <AuthCard
      {...(enrollment.step === "recovery-codes"
        ? recoveryCodesHeading
        : setUpTwoFactorHeading)}
    >
      <EnrollmentFlow
        enrollment={enrollment}
        hold={hold}
        onChange={onChange}
        onAlreadyOn={enterTheApp}
        onDone={enterTheApp}
      />
    </AuthCard>
  );
}

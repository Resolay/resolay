import {
  type AdminOAuthClient,
  disableOAuthClientApprovalRoute,
  OAuthAccess,
  type OAuthClientApproval,
  updateAdminOAuthClientRoute,
} from "@resolay/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  adminOAuthClientQuery,
  adminOAuthClientsQuery,
  api,
  oauthClientApprovalQuery,
  oauthClientApprovalsQuery,
  oauthGrantsQuery,
} from "../api.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { grantCount } from "./oauth-client-details.tsx";

const accessLabels: Record<OAuthAccess, string> = {
  read: "Read only",
  full: "Read & Write",
};

export function MaximumAccessChoices({
  value,
  onChange,
}: {
  value: OAuthAccess;
  onChange: (value: OAuthAccess) => void;
}) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1 text-[13px] font-medium">Maximum access</legend>
      {OAuthAccess.options.map((access) => (
        <label key={access} className="flex items-center gap-2 text-[13px]">
          <input
            type="radio"
            name="maximumAccess"
            value={access}
            checked={value === access}
            onChange={() => onChange(access)}
          />
          {accessLabels[access]}
        </label>
      ))}
    </fieldset>
  );
}

export function MaximumAccessRow({
  client,
}: {
  client: AdminOAuthClient | OAuthClientApproval;
}) {
  const { id, name, maximumAccess } = client;
  const approval = "clientId" in client;
  const [nextAccess, setNextAccess] = useState<OAuthAccess | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const counts = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const current = approval
        ? await queryClient.fetchQuery({
            ...oauthClientApprovalQuery(id),
            staleTime: 0,
          })
        : await queryClient.fetchQuery({
            ...adminOAuthClientQuery(id),
            staleTime: 0,
          });
      return current?.connections.writable ?? null;
    },
  });
  const update = useInvalidatingWrite(
    [
      approval
        ? oauthClientApprovalQuery(id).queryKey
        : adminOAuthClientQuery(id).queryKey,
      approval
        ? oauthClientApprovalsQuery.queryKey
        : adminOAuthClientsQuery.queryKey,
      oauthGrantsQuery.queryKey,
    ],
    async (maximumAccess: OAuthAccess) => {
      const options = { params: { id }, body: { maximumAccess } };
      if (approval) {
        await api.request(disableOAuthClientApprovalRoute, options);
      } else {
        await api.request(updateAdminOAuthClientRoute, options);
      }
    },
  );
  const inactive = approval && client.disabled;
  const lowering = nextAccess === "read";
  const current = counts.data;
  const description = inactive
    ? "The limit applies when the approval is enabled again."
    : lowering
      ? current == null
        ? undefined
        : current.grants === 0
          ? "No connection of this app can write now."
          : `${grantCount(current)} that can write ${current.grants === 1 ? "is" : "are"} narrowed to read at once. Raising the limit later does not give them write access again; each person approves the app again.`
      : "Existing read-only connections stay read-only. Each person approves the app again to allow writing.";
  return (
    <>
      <dt>Maximum access</dt>
      <dd className="flex flex-wrap items-center gap-2">
        <span>{accessLabels[maximumAccess]}</span>
        {inactive && (
          <span>The limit applies when the approval is enabled again.</span>
        )}
        <Dialog
          open={nextAccess !== null}
          onOpenChange={(open) => {
            if (update.isPending) return;
            setNextAccess(
              open ? (maximumAccess === "full" ? "read" : "full") : null,
            );
            if (open) {
              update.reset();
              counts.reset();
              if (maximumAccess === "full" && !inactive) counts.mutate();
            }
          }}
        >
          <DialogTrigger asChild>
            <Button aria-label="Change maximum access">Change</Button>
          </DialogTrigger>
          <DialogContent
            title={
              lowering
                ? `Limit ${name} to Read only?`
                : `Allow Read & Write for ${name}?`
            }
            {...(description === undefined ? {} : { description })}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cancel.current?.focus();
            }}
          >
            {lowering && !inactive && counts.isPending && (
              <p>Checking connections…</p>
            )}
            <ErrorAlert error={counts.error ?? update.error} />
            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose asChild>
                <Button ref={cancel} disabled={update.isPending}>
                  Cancel
                </Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={
                  update.isPending ||
                  (lowering &&
                    !inactive &&
                    (counts.isPending || current == null))
                }
                onClick={() => {
                  if (nextAccess !== null)
                    update.mutate(nextAccess, {
                      onSuccess: () => setNextAccess(null),
                    });
                }}
              >
                {lowering ? "Limit to Read only" : "Allow Read & Write"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </dd>
    </>
  );
}

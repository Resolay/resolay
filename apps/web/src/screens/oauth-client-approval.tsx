import {
  approveOAuthClientDocumentRoute,
  disableOAuthClientApprovalRoute,
  type OAuthAccess,
  type OAuthClientApproval,
  type OAuthClientDocumentPreview,
  previewOAuthClientApprovalRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  api,
  meQuery,
  oauthClientApprovalQuery,
  oauthClientApprovalsQuery,
  oauthClientPolicyQuery,
  oauthGrantsQuery,
} from "../api.ts";
import { errorAt, fieldErrors } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { KeyCell, KeyRow, KeyTable } from "../ui/key-table.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";
import { ClientId, grantCount, Redirects } from "./oauth-client-details.tsx";

import {
  MaximumAccessChoices,
  MaximumAccessRow,
} from "./oauth-client-maximum-access.tsx";

const approvalTitle = "Approve metadata document";
const relativeTime = new Intl.RelativeTimeFormat(undefined, {
  numeric: "auto",
});

function fetchedTime(at: string) {
  const seconds = (new Date(at).getTime() - Date.now()) / 1000;
  if (Math.abs(seconds) < 60)
    return relativeTime.format(Math.round(seconds), "second");
  if (Math.abs(seconds) < 3600)
    return relativeTime.format(Math.round(seconds / 60), "minute");
  if (Math.abs(seconds) < 86400)
    return relativeTime.format(Math.round(seconds / 3600), "hour");
  return relativeTime.format(Math.round(seconds / 86400), "day");
}

function unapprovedRedirects(count: number) {
  return count === 1
    ? "The document now lists 1 redirect URI that is not approved."
    : `The document now lists ${count} redirect URIs that are not approved.`;
}

export function ApprovedMetadataDocuments() {
  const { data: approvals } = useSuspenseQuery({
    ...oauthClientApprovalsQuery,
    refetchOnMount: "always",
  });
  return (
    <section className="grid gap-3">
      <h3 className="text-sm font-semibold">Approved metadata documents</h3>
      <p className="text-[13px] text-ink-muted">
        Apps that publish their client ID as an https URL. Approve the exact URL
        an app uses; the app may connect only through the redirect URIs you
        approved.
      </p>
      {approvals.length === 0 ? (
        <p className="text-[13px] text-ink-muted">
          No metadata documents approved.
        </p>
      ) : (
        <KeyTable
          actions={false}
          columns={[
            "Name",
            "Client ID URL",
            "Redirect URIs",
            "Status",
            "Connections",
            "Approved by",
            "Approved",
          ]}
        >
          {approvals.map((approval) => {
            const changed = approval.documentNow?.notApproved.length ?? 0;
            return (
              <KeyRow key={approval.id}>
                <KeyCell column="Name" wrap="anywhere">
                  <Link
                    to="/settings/admin/oauth-clients/approvals/$id"
                    params={{ id: approval.id }}
                    className="font-medium hover:underline"
                  >
                    {approval.name}
                  </Link>
                  {changed > 0 && (
                    <p className="text-xs text-ink-muted">
                      {unapprovedRedirects(changed)}
                    </p>
                  )}
                </KeyCell>
                <KeyCell column="Client ID URL" wrap="anywhere">
                  <ClientId id={approval.clientId} url />
                </KeyCell>
                <KeyCell column="Redirect URIs">
                  {approval.redirectUris.length} approved
                </KeyCell>
                <KeyCell column="Status">
                  {approval.disabled ? "Disabled" : "Approved"}
                </KeyCell>
                <KeyCell column="Connections">
                  {grantCount(approval.connections, ", ")}
                </KeyCell>
                <KeyCell column="Approved by" wrap="anywhere">
                  {approval.approvedBy.displayName}
                </KeyCell>
                <KeyCell column="Approved">
                  <When at={approval.approvedAt} />
                </KeyCell>
              </KeyRow>
            );
          })}
        </KeyTable>
      )}
      <div>
        <ApprovalDialog />
      </div>
    </section>
  );
}

function ApprovalDialog({ approval }: { approval?: OAuthClientApproval }) {
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState(approval?.clientId ?? "");
  const [maximumAccess, setMaximumAccess] = useState<OAuthAccess>("full");
  const [preview, setPreview] = useState<OAuthClientDocumentPreview | null>(
    null,
  );
  const queryClient = useQueryClient();
  const fetchDocument = useMutation({
    gcTime: 0,
    mutationFn: (id: string) =>
      api.request(previewOAuthClientApprovalRoute, { body: { clientId: id } }),
    onSuccess: (document) => {
      setMaximumAccess(document.maximumAccess);
      setPreview(document);
    },
  });
  const approve = useMutation({
    gcTime: 0,
    mutationFn: (preview: string) =>
      api.request(approveOAuthClientDocumentRoute, {
        body: { preview, maximumAccess },
      }),
    onSuccess: async (saved) => {
      queryClient.setQueryData(
        oauthClientApprovalQuery(saved.id).queryKey,
        saved,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: oauthClientApprovalsQuery.queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: oauthClientPolicyQuery.queryKey,
        }),
        queryClient.invalidateQueries({ queryKey: oauthGrantsQuery.queryKey }),
      ]);
      setOpen(false);
      setPreview(null);
    },
    onError: (error) => {
      if (isProblem(error, "validation")) {
        fetchDocument.reset();
        setPreview(null);
      }
    },
  });
  const pending = fetchDocument.isPending || approve.isPending;
  const validation = fieldErrors(fetchDocument.error ?? approve.error);
  const fieldError =
    errorAt(validation, "/clientId") ??
    errorAt(validation, "/preview") ??
    (isProblem(fetchDocument.error, "client-document-invalid")
      ? fetchDocument.error.message
      : undefined);
  function changeOpen(next: boolean) {
    if (pending) return;
    setOpen(next);
    setClientId(approval?.clientId ?? "");
    setPreview(null);
    approve.reset();
    fetchDocument.reset();
    if (next && approval) fetchDocument.mutate(approval.clientId);
  }
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button>{approval ? "Approve again" : approvalTitle}</Button>
      </DialogTrigger>
      <DialogContent
        title={
          approval
            ? `Approve ${preview?.name ?? approval.name} again?`
            : approvalTitle
        }
      >
        {preview ? (
          <>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px] [&>dt]:text-ink-muted">
              <dt>Name</dt>
              <dd className="wrap-anywhere">{preview.name}</dd>
              <dt>Host</dt>
              <dd className="wrap-anywhere">{preview.host}</dd>
              <dt>Redirect URIs</dt>
              <dd>
                <Redirects
                  uris={preview.redirectUris}
                  added={preview.added}
                  publicClient
                />
              </dd>
            </dl>
            {preview.dropped.length > 0 && (
              <div className="grid gap-1">
                <p>No longer in the document. Approving again removes them.</p>
                <Redirects uris={preview.dropped} publicClient />
              </div>
            )}
            <p>
              While Only OAuth clients allowed by an admin is on, this app may
              connect through these redirect URIs only. If its document later
              lists others, they stay refused until you approve it again.
            </p>
            {preview.grantsEnding.grants > 0 && (
              <p>
                {grantCount(preview.grantsEnding)} through other redirect URIs{" "}
                {preview.grantsEnding.grants === 1 ? "ends" : "end"} at once.
              </p>
            )}
            {approval?.disabled && (
              <p>Connections ended when it was disabled do not come back.</p>
            )}
            {maximumAccess === "read" &&
              preview.connections.writable.grants > 0 && (
                <p>
                  {grantCount(preview.connections.writable)} that can write{" "}
                  {preview.connections.writable.grants === 1 ? "is" : "are"}{" "}
                  narrowed to read.
                </p>
              )}
            <MaximumAccessChoices
              value={maximumAccess}
              onChange={setMaximumAccess}
            />
            <ErrorAlert error={approve.error} />
            <div className="flex justify-end gap-2">
              <Button
                disabled={pending}
                onClick={() => {
                  setPreview(null);
                  fetchDocument.reset();
                }}
              >
                Back
              </Button>
              <Button
                variant="primary"
                disabled={pending}
                onClick={() => approve.mutate(preview.preview)}
              >
                Approve
              </Button>
            </div>
          </>
        ) : (
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              approve.reset();
              fetchDocument.mutate(clientId);
            }}
          >
            <TextField
              label="Client ID URL"
              name="clientId"
              value={clientId}
              onChange={(event) => setClientId(event.currentTarget.value)}
              readOnly={approval !== undefined}
              required
              hint="The exact https URL the app uses as its client ID. It must match character for character: a trailing slash or a different case is another client."
              {...(fieldError === undefined ? {} : { error: fieldError })}
            />
            {fieldError === undefined && (
              <ErrorAlert error={fetchDocument.error ?? approve.error} />
            )}
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button disabled={pending}>Cancel</Button>
              </DialogClose>
              <Button type="submit" variant="primary" disabled={pending}>
                {fetchDocument.isPending
                  ? "Fetching document…"
                  : "Fetch document"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export async function loadOAuthClientApproval(
  queryClient: QueryClient,
  id: string,
) {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.workspaceRole === "owner") {
    await Promise.all([
      queryClient.ensureQueryData(oauthClientApprovalQuery(id)),
      queryClient.ensureQueryData(oauthClientPolicyQuery),
    ]);
  }
}

export function OAuthClientApprovalScreen({ id }: { id: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.workspaceRole === "owner" ? (
    <ApprovalDetail key={id} id={id} />
  ) : (
    <NotFound />
  );
}

function ApprovalDetail({ id }: { id: string }) {
  const { data: approval } = useSuspenseQuery({
    ...oauthClientApprovalQuery(id),
    refetchOnMount: "always",
  });
  if (!approval) return <NotFound />;
  const { documentNow, disabled } = approval;
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-8 px-6 py-8">
      <header className="grid gap-3">
        <nav aria-label="Breadcrumb">
          <Link
            to="/settings/admin/oauth-clients"
            className="text-[13px] text-ink-muted hover:underline"
          >
            OAuth clients
          </Link>
        </nav>
        <h1 className="break-words text-xl font-semibold tracking-tight">
          {approval.name}
        </h1>
      </header>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-[13px] [&>dt]:text-ink-muted">
        <dt>Client ID URL</dt>
        <dd>
          <ClientId id={approval.clientId} url />
        </dd>
        <dt>Host</dt>
        <dd className="wrap-anywhere">{approval.host}</dd>
        <dt>Redirect URIs</dt>
        <dd>
          <Redirects uris={approval.redirectUris} publicClient />
        </dd>
        <MaximumAccessRow client={approval} />
        <dt>Status</dt>
        <dd>{disabled ? "Disabled" : "Approved"}</dd>
        <dt>Approved by</dt>
        <dd>{approval.approvedBy.displayName}</dd>
        <dt>Approved</dt>
        <dd>
          <When at={approval.approvedAt} />
        </dd>
        <dt>Connections</dt>
        <dd>{grantCount(approval.connections, ", ")}</dd>
        <dt>Last used</dt>
        <dd>
          {approval.lastUsedAt ? <When at={approval.lastUsedAt} /> : "Never"}
        </dd>
      </dl>
      {documentNow && (
        <div className="grid gap-1 text-[13px]">
          <p>
            The server last fetched the document{" "}
            <time dateTime={documentNow.fetchedAt}>
              {fetchedTime(documentNow.fetchedAt)}
            </time>
            .
          </p>
          {documentNow.notApproved.length > 0 && (
            <>
              <p>{unapprovedRedirects(documentNow.notApproved.length)}</p>
              <Redirects uris={documentNow.notApproved} publicClient />
            </>
          )}
        </div>
      )}
      <p className="text-[13px] text-ink-muted">
        A metadata document client is public. Its client ID URL is not a secret,
        so it does not prove which app is calling. The redirect URIs decide
        where an approval goes.
      </p>
      <div className="flex flex-wrap gap-2">
        <ApprovalDialog approval={approval} />
        {!disabled && <DisableApproval approval={approval} />}
      </div>
    </div>
  );
}

function DisableApproval({ approval }: { approval: OAuthClientApproval }) {
  const { id, name } = approval;
  const [open, setOpen] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const counts = useMutation({
    mutationFn: async () => {
      const [current, policy] = await Promise.all([
        queryClient.fetchQuery({
          ...oauthClientApprovalQuery(id),
          staleTime: 0,
        }),
        queryClient.fetchQuery({ ...oauthClientPolicyQuery, staleTime: 0 }),
      ]);
      return current
        ? { ...current.connections, mode: policy.registeredClientsOnly }
        : null;
    },
  });
  const disable = useInvalidatingWrite(
    [
      oauthClientApprovalQuery(id).queryKey,
      oauthClientApprovalsQuery.queryKey,
      oauthClientPolicyQuery.queryKey,
      oauthGrantsQuery.queryKey,
    ],
    () =>
      api.request(disableOAuthClientApprovalRoute, {
        params: { id },
        body: { disabled: true },
      }),
  );
  const current = counts.data;
  const description =
    current == null
      ? undefined
      : current.grants === 0
        ? "Nobody is connected with this document. While Only OAuth clients allowed by an admin is on, nobody can connect with it until you approve it again."
        : `${grantCount(current)} ${current.grants === 1 ? "ends at once, and its" : "end at once, and their"} tokens stop working. While Only OAuth clients allowed by an admin is on, nobody can connect with this document until you approve it again. Approving it again does not bring the connections back.`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) counts.mutate();
      }}
    >
      <DialogTrigger asChild>
        <Button>Disable approval</Button>
      </DialogTrigger>
      <DialogContent
        title={`Disable the approval of ${name}?`}
        {...(description === undefined ? {} : { description })}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        {counts.isPending && <p>Checking connections…</p>}
        {current?.mode === false && (
          <p>
            Only OAuth clients allowed by an admin is off, so this app can still
            connect without an approval.
          </p>
        )}
        <ErrorAlert error={counts.error ?? disable.error} />
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button ref={cancel} disabled={disable.isPending}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            variant="primary"
            disabled={counts.isPending || current == null || disable.isPending}
            onClick={() =>
              disable.mutate(undefined, { onSuccess: () => setOpen(false) })
            }
          >
            Disable approval
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

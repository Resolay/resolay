import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { authPolicyQuery, meQuery } from "../api.ts";
import { Banner } from "./offline-banner.tsx";

export function BreakGlassBanner() {
  const { data: me } = useSuspenseQuery(meQuery);
  const isAdmin = me.role === "admin";
  const { data: policy } = useQuery({ ...authPolicyQuery, enabled: isAdmin });
  return isAdmin && policy?.breakGlass ? (
    <div role="status">
      <Banner>
        Break-glass is on. Admins can sign in with a password. Set
        RESOLAY_BREAK_GLASS=off and restart the server when you are done.
      </Banner>
    </div>
  ) : null;
}

import { createMyChatIntegrationRoute } from "@resolay/schema";
import { api, myChatIntegrationsQuery } from "../api.ts";
import { ChatChannels } from "./chat-channels.tsx";

export function NotificationsScreen() {
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Notifications</h1>
      </header>
      <ChatChannels
        description="Resolay posts to each channel when someone else makes you the holder of a task."
        query={myChatIntegrationsQuery}
        create={(channel, form) =>
          api.request(createMyChatIntegrationRoute, {
            body: { ...channel, mentions: form.get("mentions") === "on" },
          })
        }
        createField={
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" name="mentions" defaultChecked />
            Also post comments that mention me
          </label>
        }
      />
    </div>
  );
}

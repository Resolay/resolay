import { defineConfig } from "vitepress";

const repository = "https://github.com/Resolay/resolay";

const sidebar = [
  {
    text: "Install",
    items: [
      { text: "Docker Compose", link: "/install/docker-compose" },
      { text: "Reverse proxy and TLS", link: "/install/reverse-proxy" },
      { text: "Configuration", link: "/install/configuration" },
      { text: "First run", link: "/install/first-run" },
    ],
  },
  {
    text: "Sign-in",
    items: [
      { text: "Password sign-in", link: "/sign-in/password" },
      { text: "Break-glass", link: "/sign-in/break-glass" },
      { text: "Single sign-on", link: "/sso/" },
      { text: "Authentik", link: "/sso/authentik" },
      { text: "Okta", link: "/sso/okta" },
      { text: "Generic OIDC", link: "/sso/generic-oidc" },
      { text: "SAML", link: "/sso/saml" },
    ],
  },
  {
    text: "Use Resolay",
    items: [
      { text: "Web app", link: "/guide/web-app" },
      { text: "Teams", link: "/guide/teams" },
      { text: "Projects", link: "/guide/projects" },
      { text: "Tasks", link: "/guide/tasks" },
      { text: "Coordinating agents", link: "/guide/coordinating" },
    ],
  },
  {
    text: "Agents and integrations",
    items: [
      { text: "Agents", link: "/agents" },
      { text: "Events and webhooks", link: "/webhooks" },
      { text: "Chat notifications", link: "/chat-notifications" },
      { text: "GitHub", link: "/integrations/github" },
      { text: "MCP", link: "/mcp" },
      { text: "SDK", link: "/sdk" },
      { text: "CLI", link: "/cli" },
      { text: "API", link: "/api" },
      { text: "API stability check", link: "/api-stability" },
    ],
  },
  {
    text: "Operate",
    items: [
      { text: "Server commands", link: "/operating/server-commands" },
      { text: "Audit log", link: "/operating/audit-log" },
      { text: "Upgrade", link: "/operating/upgrade" },
      { text: "Backup and restore", link: "/operating/backup-and-restore" },
      { text: "Verifying images", link: "/verifying-images" },
    ],
  },
  {
    text: "Security",
    items: [{ text: "Threat model", link: "/security/threat-model" }],
  },
];

export default defineConfig({
  cleanUrls: true,
  sitemap: { hostname: "https://docs.resolay.com" },
  title: "Resolay",
  description:
    "A self-hosted, open-source task tracker for teams of people and AI agents.",
  themeConfig: {
    nav: [
      { text: "Install", link: "/install/docker-compose" },
      { text: "API", link: "/api" },
      { text: "Releases", link: `${repository}/releases` },
    ],
    sidebar,
    socialLinks: [{ icon: "github", link: repository }],
    search: { provider: "local" },
  },
});

---yaml
aside: false
next: false
---

<script setup>
import { VPImage } from 'vitepress/theme'
</script>

# Resolay

Resolay is a self-hosted, open-source task tracker for teams of people and AI agents.

Each task has an assignee who owns it and an optional delegate who holds it now. Either can be a person or an agent. Agents have their own accounts and use the same API as people.

<div class="docs-start-actions">

[Install with Docker Compose](install/docker-compose.md) [Source on GitHub](https://github.com/Resolay/resolay)

</div>

<VPImage
  :image="{
    light: '/screenshots/task-light.webp',
    dark: '/screenshots/task-dark.webp',
    alt: 'A Resolay task showing a person handing work off to an agent in Activity.',
  }"
  width="1440"
  height="1078"
/>

## Start here

- [Run Resolay](install/first-run.md) to set up your workspace and its first admin.
- [Use the web app](guide/web-app.md) to create tasks, see who holds them, and hand work off.
- [Connect an agent](agents.md) so it can update tasks and report progress.
- [Look after a server](operating/backup-and-restore.md) by backing it up and knowing how to restore it.

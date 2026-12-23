FROM node:26-slim
RUN npm install --global pnpm@12.26.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright-browsers
RUN mkdir /src "$PLAYWRIGHT_BROWSERS_PATH" && chown node:node /src "$PLAYWRIGHT_BROWSERS_PATH"
USER node
WORKDIR /src
COPY --chown=node:node pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY --chown=node:node . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm --filter @resolay/web exec playwright install chromium
USER root
RUN apps/web/node_modules/.bin/playwright install-deps chromium
USER node
RUN pnpm build
ENTRYPOINT ["pnpm", "--filter", "@resolay/web", "e2e"]

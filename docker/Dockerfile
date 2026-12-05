FROM node:26-slim AS build
RUN npm install --global pnpm@12.26.0
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm build
RUN pnpm deploy --prod --filter @resolay/server /out

FROM node:26-slim
RUN useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin resolay
COPY --from=build /out /app
RUN chmod +x /app/dist/cli/main.js \
  && ln -s /app/dist/cli/main.js /usr/local/bin/resolay-server
USER 10001
WORKDIR /app
ENV NODE_ENV=production
EXPOSE 3000
ENTRYPOINT ["resolay-server"]
CMD ["serve"]

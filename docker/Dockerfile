FROM --platform=$BUILDPLATFORM node:26-slim AS accounts
RUN useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin resolay

FROM --platform=$BUILDPLATFORM node:26-slim AS build
RUN npm install --global pnpm@12.26.0
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm build
RUN mkdir --parents /rootfs/usr/local/bin \
  && ln --symbolic /app/dist/cli/main.js /rootfs/usr/local/bin/resolay-server
ARG TARGETARCH
RUN case "$TARGETARCH" in \
    amd64) cpu=x64 ;; \
    arm64) cpu=arm64 ;; \
    *) echo "TARGETARCH is '$TARGETARCH'. This image builds for linux/amd64 and linux/arm64 with BuildKit." >&2; exit 1 ;; \
  esac \
  && pnpm deploy --prod --filter @resolay/server --os=linux --libc=glibc --cpu="$cpu" /rootfs/app \
  && chmod +x /rootfs/app/dist/cli/main.js

FROM node:26-slim
COPY --from=build /rootfs/ /
COPY --from=accounts /etc/passwd /etc/group /etc/shadow /etc/gshadow /etc/
USER 10001
WORKDIR /app
ENV NODE_ENV=production
EXPOSE 3000
ENTRYPOINT ["resolay-server"]
CMD ["serve"]

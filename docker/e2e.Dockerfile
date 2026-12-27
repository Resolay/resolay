FROM mcr.microsoft.com/playwright:v1.65.2-noble
RUN npm install --global pnpm@12.26.0
USER pwuser
WORKDIR /home/pwuser/results
WORKDIR /home/pwuser/resolay
COPY --chown=pwuser pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=pwuser patches/ patches/
RUN pnpm fetch
COPY --chown=pwuser . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm build
WORKDIR apps/web
ENV RESOLAY_CAPTURES_DIR=/home/pwuser/results/captures

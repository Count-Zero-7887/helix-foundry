FROM node:24-bookworm-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY src ./src
COPY sql ./sql
USER 65532:65532
ENTRYPOINT ["node", "src/cli.ts"]
CMD ["run", "--config", "/run/secrets/archive-config"]

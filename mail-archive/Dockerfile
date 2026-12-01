FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY src ./src
COPY sql ./sql
USER 65532:65532
ENTRYPOINT ["node", "src/cli.ts"]
CMD ["run", "--config", "/run/secrets/archive-config"]

# Domino backend: the API, the MCP server and the daemon in one container (Railway).
# State lives on a volume mounted at /data; keys and secrets come from environment variables.
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends tar ca-certificates && rm -rf /var/lib/apt/lists/* \
  && corepack enable && corepack prepare pnpm@10.24.0 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@domino/services..." \
  && pnpm --filter "@domino/services..." build
ENV NODE_ENV=production DOMINO_DATA_DIR=.domino
CMD ["bash", "deploy/start.sh"]

FROM public.ecr.aws/docker/library/node:22-trixie-slim

# pg_dump can back up a server of the same or an older major version.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates postgresql-client-17 util-linux \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY runtime/ runtime/
COPY runtime-cc/ runtime-cc/
COPY deploy/ deploy/
RUN npm ci --omit=dev

ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node", "deploy/start.js"]

FROM public.ecr.aws/docker/library/node:22-trixie-slim

# pg_dump can back up a server of the same or an older major version, and refuses a newer one ("version mismatch":
# release b3d3f8aa, live is newer than 17). Debian trixie ships only 17, so the client comes from the PostgreSQL
# project's own apt repository, signed by its key kept in this repo (fingerprint B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8).
# 19 is the newest major: it backs up and restores servers from 9.2 through 19.
COPY deploy/pgdg.asc /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && echo 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main' \
      > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-19 util-linux \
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
# Each program gets its own database login (deploy/runtime-logins.js). The operator installs no image without this (deploy/image-label.js).
LABEL org.archie.database-logins=program-attempt
# The gateway's login reads only named tables and columns once this image has migrated (0028), and this image's gateway works with no more.
LABEL org.archie.gateway-reads=named-columns
# With the list of people in its start command this image goes by the one in the database (deploy/people-start.js).
LABEL org.archie.people-list=database
# The launcher takes a file of changed secrets (deploy/secrets-file.js). Once one is in use the operator installs no image without this.
LABEL org.archie.secrets-file=sealed-1
# Starts as root only so that, with ARCHIE_SEPARATE_USERS=on, the launcher can run the three programs as separate users and then give root up
# (deploy/isolate.js). Without that setting it drops to the node user itself.
USER root
EXPOSE 8080
CMD ["node", "deploy/start.js"]

# The per-user sandbox image (step 4). Built by src/image.js through Archil's Dockerfile builds, with a build
# context holding the runner (runtime-cc and the workspaces it needs) from this repo.
#
# - Claude Code is pinned to the version runtime-cc was checked against (runtime-cc/src/settings.js).
# - bubblewrap + socat: Claude Code's Bash sandbox. Whether it can start on Archil's kernel is the step-4
#   hard gate (scripts/sandbox-gate.mjs).
# - bin/run-group (root-owned) gives each run its own cgroup, so a run can be ended exactly. Needs cgroup v2.
# - bin/mount-tools (root) mounts the tools a person connected under /mcp, with mcpfs and fuse3.
# - bin/check-tools (root) is for the hard gate only: does a tool with a run's grant work here, and is the grant out of reach?
# - bin/archie is the command bots suggest shared facts with; see runtime-cc/src/outbox.js.
# - Runs happen as the unprivileged `archie` user (uid/gid 1001, src/names.js RUN_USER), which owns the
#   mounted disks' roots; Archil itself runs commands as root unless told otherwise.
# - /var/lib/archie-channel (src/names.js CHANNEL_ROOT), theirs too, is where a run for a channel works, and where files people
#   sent are while a run needs them: on no disk.
# - poppler-utils: Claude Code needs it to show pages of a long PDF.
# mcpfs (outside tools as folders), from a pinned commit: it has no releases. Two things are ours:
# - a tool call may take 11 minutes instead of 5 seconds, because it can wait for a person's OK (10 minutes at most). Only
#   calls: the build stops if the lines aren't there exactly as expected.
# - the program may be run but not read (0711), which makes the system close its memory and environment to the user it runs as:
#   a run's grant for a tool is in there. mount-tools checks that.
FROM rust:1-bookworm AS mcpfs
RUN apt-get update -q && apt-get install -y -q --no-install-recommends pkg-config libssl-dev git ca-certificates \
 && git clone -q https://github.com/openai/mcpfs /src && cd /src && git checkout -q 48b359f \
 && sed -i -e 's/^const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);$/&\nconst CALL_TIMEOUT: Duration = Duration::from_secs(660);/' \
      -e '/^pub(crate) async fn call(/,/^}/s/request(client, message, REQUEST_TIMEOUT)/request(client, message, CALL_TIMEOUT)/' vfs/src/mcp.rs \
 && [ "$(git diff --numstat | tr '\t' ' ')" = '2 1 vfs/src/mcp.rs' ] && [ "$(grep -c CALL_TIMEOUT vfs/src/mcp.rs)" = 2 ] \
 && cargo build --workspace --locked --release \
 && install -m 0755 target/release/mcpfs-fusefs /usr/local/bin/

FROM node:22-bookworm
COPY --from=mcpfs /usr/local/bin/mcpfs-fusefs /usr/local/bin/
RUN chown root:root /usr/local/bin/mcpfs-fusefs && chmod 0711 /usr/local/bin/mcpfs-fusefs

RUN apt-get update -q \
 && apt-get install -y -q --no-install-recommends bubblewrap socat fuse3 ca-certificates poppler-utils \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code@2.1.346 \
 && claude --version

RUN groupadd --gid 1001 archie \
 && useradd --uid 1001 --gid 1001 --no-create-home --home-dir /mnt/archil/home --shell /bin/sh archie \
 && mkdir -p /mnt/archil/home /mnt/archil/user /mnt/archil/bots /mcp \
 && install -d -o 1001 -g 1001 -m 0700 /var/lib/archie-channel

COPY . /opt/archie
RUN cd /opt/archie \
 && npm install --omit=dev --no-audit --no-fund \
 && chmod 0755 runtime-cc/bin/archie-cc-run.js bin/fake-claude bin/run-group bin/mount-tools bin/check-tools \
 && install -m 0755 bin/archie /usr/local/bin/archie \
 && ln -s /opt/archie/runtime-cc/bin/archie-cc-run.js /usr/local/bin/archie-cc-run

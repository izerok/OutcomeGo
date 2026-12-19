# OutcomeGo all-in-one: server + worker + computer + PostgreSQL in one image.
#
# Built with docker buildx bake (see docker-bake.hcl in this directory), which
# feeds the existing computer/server/worker/migrate image targets in as named
# build contexts. Building this file directly with `docker build` will not
# work: the `computer`, `server`, `worker` and `migrate` contexts only exist
# through bake. No upstream Dockerfile is modified.
#
# Runtime contract: one volume at /data, one published port (8787). The
# container needs the same privilege level as the upstream computer service
# (cap_add ALL, seccomp/apparmor unconfined, /dev/net/tun); see README.md.

FROM computer AS runtime

ARG OUTCOMEGO_VERSION=0.1.9
ARG TARGETARCH

# PostgreSQL 17 (same major as deploy/compose.yaml's postgres:17-alpine, so
# pg_dump/restore migration between the two forms stays same-version),
# supervisord as the in-container process guardian, libopus0 for the server
# bundle (the only extra library docker/app.Dockerfile adds for it).
# The computer image redirects apt state into the /usr/local volume and hooks
# dpkg to record bot installs (docker/apt-keep-installs.conf). That machinery
# is for runtime bot installs, so park it during this build-time install and
# refresh the apt baselines afterwards, or PostgreSQL/supervisor would be
# recorded as bot-installed packages.
RUN --mount=type=cache,id=apt-${TARGETARCH},target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=apt-lists-${TARGETARCH},target=/var/lib/apt/lists,sharing=locked \
  rm -f /etc/apt/apt.conf.d/docker-clean \
  && mv /etc/apt/apt.conf.d/90outcomego-keep-installs /tmp/90outcomego-keep-installs \
  && apt-get update \
  && apt-get install -y --no-install-recommends gnupg \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
       | gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg \
  && . /etc/os-release \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
       > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
       postgresql-17 postgresql-client-17 supervisor libopus0 \
  && rm -rf /var/lib/postgresql/17/main \
  && mkdir -p /var/run/postgresql \
  && chown postgres:postgres /var/run/postgresql \
  && mv /tmp/90outcomego-keep-installs /etc/apt/apt.conf.d/90outcomego-keep-installs \
  && dpkg-query -W -f='${Package}\n' | sort > /usr/share/outcomego/apt-baseline \
  && find /etc/apt/sources.list /etc/apt/sources.list.d /etc/apt/keyrings /etc/apt/trusted.gpg /etc/apt/trusted.gpg.d \
       /etc/apt/preferences.d /usr/share/keyrings -type f 2>/dev/null | sort > /usr/share/outcomego/apt-sources-baseline

# Server bundle + web UI, worker bundle + its Node 22 binary, db migrate tree.
COPY --from=server /app/main.js /opt/outcomego/server/main.js
COPY --from=server /app/web /opt/outcomego/server/web
COPY --from=worker /app/main.js /opt/outcomego/worker/main.js
COPY --from=worker /app/healthcheck.js /opt/outcomego/worker/healthcheck.js
COPY --from=worker /usr/local/bin/node /opt/outcomego/bin/node
COPY --from=migrate /app /opt/outcomego/db

COPY deploy/all-in-one/entrypoint.sh /usr/lib/outcomego/bin/outcomego-aio-entrypoint
COPY deploy/all-in-one/create-account.sh /usr/local-aio/bin/outcomego-create-account
COPY deploy/all-in-one/backup.sh /usr/local-aio/bin/outcomego-backup
COPY deploy/all-in-one/worker-run.sh /usr/local-aio/bin/outcomego-worker-run
COPY deploy/all-in-one/supervisord.conf /etc/supervisor/supervisord.conf

# /data is the single volume. The application hard-codes /home/box, /workspace,
# /asset-store, /box-store and /usr/local, so the entrypoint bind-mounts the
# matching /data subdirectories over those paths at container start (bind
# mounts, not symlinks: the app's lexical path containment re-checks realpath
# against the lexical root, which a symlinked /workspace fails). /usr/local
# is a symlink here only as a pre-entrypoint placeholder because the image
# ships it empty by design (bots install into it) and nothing at build time
# may write there after this point; the entrypoint replaces it with the bind
# mount before any application process starts.
RUN chmod 0755 /usr/lib/outcomego/bin/outcomego-aio-entrypoint \
      /usr/local-aio/bin/outcomego-create-account \
      /usr/local-aio/bin/outcomego-backup \
      /usr/local-aio/bin/outcomego-worker-run \
  && ln -s /usr/local-aio/bin/outcomego-create-account /usr/bin/outcomego-create-account \
  && ln -s /usr/local-aio/bin/outcomego-backup /usr/bin/outcomego-backup \
  && rm -rf /usr/local \
  && ln -s /data/local /usr/local \
  && chown -R box:box /opt/outcomego

ENV OUTCOMEGO_VERSION=${OUTCOMEGO_VERSION} \
    OUTCOMEGO_AIO=1 \
    NODE_ENV=production

VOLUME ["/data"]
EXPOSE 8787

# The ! -L checks make the symlink fallback (bind mount unavailable) show up
# as unhealthy instead of a healthy-looking container whose bot workspace
# provisioning is broken.
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD test ! -L /workspace && test ! -L /home/box && test ! -L /asset-store && test ! -L /box-store && test ! -L /usr/local && /usr/lib/outcomego/bin/bun -e "const r=await fetch('http://127.0.0.1:8787/api/v0/health');const b=await r.json();process.exit(r.ok&&b.status==='ready'?0:1)"

ENTRYPOINT ["tini", "--", "/usr/lib/outcomego/bin/outcomego-aio-entrypoint"]

# Railway project infrastructure

`railway.ts` defines all services, databases, volumes, buckets, and groups.
`base.ts` selects the `base` partial (both databases, their existing volumes,
both private buckets and `rpc-cache`). `railway.ts` selects the `applications`
partial (the seven consumer/application services). The named
`defineInfrastructure` export is for complete offline inventory and tests only.
Removing a resource from its owning partial can delete it on apply. IaC supplies connection references. Provider URLs and
operator secrets stay in Railway through `preserve()`; optional overrides remain
outside IaC ownership. Configure and verify the cache before routing consumers.
IaC sets `rpc-cache.RPC_CACHE_DATABASE_URL` to a reference to
`rpc-cache-postgres.DATABASE_URL`, matching the indexer's database linkage.
Set the production shared variable `DISCORD_WEBHOOK_URL` for `indexer-monitor`.
IaC preserves the snapshot jobs' production service values. Set the shared
`DISCORD_WEBHOOK_URL_PREVIEW` for all three jobs. Each job selects its webhook at
runtime. See
[setup and PR isolation](../docs/discord-notifications.md). Do not commit webhook URLs.

Both `Postgres` and `rpc-cache-postgres` use the create-only password policy in
[`railway.ts`](railway.ts):
`${{ secret(64, "0123456789abcdef") }}` as a template `defaultValue`, matching
Railway's official Postgres template. Bare `secret(...)` text is not a generated
password. New databases request a random, URL-safe password;
existing passwords use `preserve()`.
The config reads target-environment service names and volume capacities through `railway api` before
planning. A failed or incomplete lookup aborts the plan. Offline checks without
an environment ID preserve passwords instead of requesting generation.
Before applying the cache URL reference in an existing environment, ensure its
database password is URL-safe. Existing credentials require a coordinated database
role and Railway variable update; changing `POSTGRES_PASSWORD` alone is insufficient.
Automatic production release checks this password policy once before the base stage
and stops if rotation is still required. This check does not modify credentials
or verify that a PostgreSQL role rotation has been completed.
Automatic release requires the cache database and both bucket instances to be
provisioned first. The base stage converges, then CI uploads the exact merged
source to `rpc-cache` and requires its active `/release-health` deployment
before applying applications. The first successful probe checks storage and all
nine archive routes; later HTTP 204 responses confirm that activation check,
not fresh runtime health. Existing `*` ownership requires separate Railway
migration before applying named partials; do not remove or rename resources to
work around that limitation.

Both database volumes target 20,000 MB in production and previews. Existing
larger capacities are retained: the requested capacity is the greater of
20,000 MB and the live volume capacity. Plans can grow smaller volumes without
requesting a shrink or data migration. The main database uses `postgres-volume`.
The cache uses `rpc-cache-postgres-volume`.

Both database source-image changes are blocked from automatic apply. The
[production rebuild procedure](../docs/indexer-operations.md#database-major-version-rebuild) requires separate approval;
cache data and production mounts remain unchanged.

See the [automatic CI gates and release recovery](../docs/railway-self-hosting.md#automatic-plan-and-apply)
for planning/apply on every reviewed merge into `master`, environment-only deployment credentials,
activation prerequisites and queued-release recovery. PRs have no production token
or live plan; source policy does not prove live GitHub protections or deployed privacy.
The production job reads the target project and environment IDs from GitHub's
`production` environment variables. For local native plans against a renamed
production environment, set `RAILWAY_PRODUCTION_ENVIRONMENT_ID` to its verified
ID; do not use the selected preview's ID.

The daily (00:00 UTC)/manual [Railway config drift workflow](../.github/workflows/railway-drift.yml)
checks both partials (including ownership claims) with the scoped production
project token `RAILWAY_TOKEN`, without applying or publishing raw plans. Drift
failures are advisory, and the release gate excludes drift suites. Railway Wait
for CI can still wait for a pending drift workflow to finish.
See the [scheduled drift check](../docs/railway-self-hosting.md#scheduled-configuration-drift-check).

For local native plan/review/apply, private artifact permissions and deployment
acceptance, use the [operator runbook](../docs/railway-self-hosting.md#manual-iac-plan-and-deployment).
Native exit zero alone does not establish success. Bootstrap, public-domain
provisioning, troubleshooting and rollback remain in that guide.

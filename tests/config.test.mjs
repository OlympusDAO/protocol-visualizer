import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { createRailwayContext } from "railway/iac";
import { parse } from "yaml";
import { defineInfrastructure } from "../.railway/railway.ts";

const railwayServices = defineInfrastructure(
  createRailwayContext({ environment: "production" })
).resources.flat(Infinity);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

const dockerfileContent = (path) => readFileSync(path, "utf8");

test("frontend builds retain dependency ordering and dist output without caching external sources", () => {
  assert.deepEqual(readJson("turbo.json").tasks["frontend#build"], {
    dependsOn: ["^build"],
    outputs: ["dist/**"],
    cache: false,
  });
});

test("chain catalog and indexer agree on indexed networks", () => {
  const chains = readJson("packages/protocol-config/protocol-chains.json");
  assert.equal(
    new Set(chains.map((chain) => chain.chainId)).size,
    chains.length
  );
  const indexedIds = chains
    .filter((chain) => chain.availability === "indexed")
    .map((chain) => chain.chainId)
    .sort((a, b) => a - b);
  const configuredIds = [
    ...readFileSync("apps/indexer/config.yaml", "utf8").matchAll(
      /^ {2}- id: (\d+)$/gm
    ),
  ]
    .map((match) => Number(match[1]))
    .sort((a, b) => a - b);
  assert.deepEqual(configuredIds, indexedIds);
});

test("other contracts are valid, unique chain-scoped identities", () => {
  const contracts = readJson("packages/protocol-config/other-contracts.json");
  const identities = new Set();
  for (const contract of contracts) {
    assert.match(contract.address, /^0x[0-9a-f]{40}$/);
    assert.notEqual(contract.address, `0x${"0".repeat(40)}`);
    const identity = `${contract.chainId}:${contract.address}`;
    assert(!identities.has(identity), identity);
    identities.add(identity);
  }
});

test("snapshot pre-deploy commands fail on missing RPC settings and validate without running jobs", () => {
  const chains = readJson(
    "packages/protocol-config/protocol-chains.json"
  ).filter((chain) => chain.availability !== "historical");
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("RPC_URL_") &&
        ![
          "DISCORD_WEBHOOK_URL",
          "DISCORD_WEBHOOK_URL_PREVIEW",
          "RAILWAY_ENVIRONMENT_NAME",
        ].includes(name)
    )
  );
  environment.PROTOCOL_CHAINS_CONFIG_PATH = resolve(
    "packages/protocol-config/protocol-chains.json"
  );
  environment.SNAPSHOT_CHAIN_IDS = "1";
  const configured = Object.fromEntries(
    chains.map(({ chainId }) => [
      `RPC_URL_${chainId}`,
      "https://rpc.example/configured",
    ])
  );
  for (const [service, entry, environmentName, webhookName, runtimeId] of [
    [
      "snapshot-publisher",
      "publish.js",
      "production",
      "DISCORD_WEBHOOK_URL",
      "fixture-production",
    ],
    [
      "snapshot-monitor",
      "index.js",
      "production",
      "DISCORD_WEBHOOK_URL",
      "fixture-production",
    ],
    [
      "snapshot-publisher",
      "publish.js",
      "renamed-production",
      "DISCORD_WEBHOOK_URL_PREVIEW",
      "fixture-production",
    ],
    [
      "snapshot-monitor",
      "index.js",
      "renamed-production",
      "DISCORD_WEBHOOK_URL_PREVIEW",
      "fixture-production",
    ],
    [
      "snapshot-publisher",
      "publish.js",
      " production ",
      "DISCORD_WEBHOOK_URL_PREVIEW",
      "fixture-preview",
    ],
    [
      "snapshot-monitor",
      "index.js",
      " production ",
      "DISCORD_WEBHOOK_URL_PREVIEW",
      "fixture-preview",
    ],
    [
      "snapshot-publisher",
      "publish.js",
      "protocol-visualizer-pr-42",
      "DISCORD_WEBHOOK_URL_PREVIEW",
      "fixture-preview",
    ],
    [
      "snapshot-monitor",
      "index.js",
      "protocol-visualizer-pr-42",
      "DISCORD_WEBHOOK_URL_PREVIEW",
      "fixture-preview",
    ],
  ]) {
    const command = railwayServices.find((node) => node.name === service).deploy
      .preDeployCommand;
    assert.deepEqual(command, [`node dist/src/${entry} --check-config`]);
    const run = (variables) =>
      spawnSync(process.execPath, [`dist/src/${entry}`, "--check-config"], {
        cwd: resolve(`apps/${service}`),
        env: {
          ...environment,
          RAILWAY_ENVIRONMENT_NAME: environmentName,
          RAILWAY_ENVIRONMENT_ID: runtimeId,
          DISCORD_WEBHOOK_URL: "https://discord.example/production",
          DISCORD_WEBHOOK_URL_PREVIEW: "https://discord.example/preview",
          ...variables,
        },
        encoding: "utf8",
        timeout: 5000,
      });
    const missing = run({
      RPC_URL_1: "  ",
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing required RPC variables: RPC_URL_1/);
    const missingName = run({
      ...configured,
      RAILWAY_ENVIRONMENT_NAME: undefined,
    });
    assert.equal(missingName.status, 1);
    assert.match(missingName.stderr, /RAILWAY_ENVIRONMENT_NAME is required/);
    for (const webhook of [undefined, "", "  "]) {
      const missingWebhook = run({
        ...configured,
        [webhookName]: webhook,
      });
      assert.equal(missingWebhook.status, 1);
      assert.match(
        missingWebhook.stderr,
        new RegExp(`${webhookName} is required`)
      );
    }
    for (const value of [
      "file:///fixture-secret",
      "http://user:fixture-secret@127.0.0.1/",
    ]) {
      const invalidWebhook = run({ ...configured, [webhookName]: value });
      assert.equal(invalidWebhook.status, 1);
      assert.match(
        invalidWebhook.stderr,
        new RegExp(`${webhookName} must be an HTTP or HTTPS URL`)
      );
      assert.doesNotMatch(invalidWebhook.stderr, /fixture-secret/);
    }
    const valid = run({
      ...configured,
      DISCORD_WEBHOOK_URL: "https://discord.example/webhook",
    });
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stdout, "");
    const subset = run({
      RPC_URL_1: configured.RPC_URL_1,
      DISCORD_WEBHOOK_URL: "https://discord.example/webhook",
    });
    assert.equal(
      subset.status,
      service === "snapshot-publisher" ? 0 : 1,
      subset.stderr
    );
  }
});

test("snapshot jobs log missing webhooks and exit unsuccessfully on startup", () => {
  for (const [service, entry] of [
    ["snapshot-publisher", "publish.js"],
    ["snapshot-monitor", "index.js"],
  ]) {
    for (const webhook of [undefined, "", "  "]) {
      const env = {
        ...process.env,
        RAILWAY_ENVIRONMENT_NAME: "production",
        DISCORD_WEBHOOK_URL: webhook,
      };
      delete env.SNAPSHOT_OUTPUT_DIR;
      const result = spawnSync(process.execPath, [`dist/src/${entry}`], {
        cwd: resolve(`apps/${service}`),
        env,
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /DISCORD_WEBHOOK_URL is required/);
      assert.doesNotMatch(result.stdout, /completed successfully/);
    }
  }
});

test("CI exposes complete image coverage using existing build, scan and integration commands", () => {
  const workflowText = readFileSync(
    ".github/workflows/security-scan.yml",
    "utf8"
  );
  const workflow = parse(workflowText);
  const imageJob = workflow.jobs.images;
  const steps = imageJob.steps;
  const { scripts } = readJson("package.json");
  const validator = readFileSync("scripts/validate-images.sh", "utf8");
  const imageNames = [
    "indexer",
    "indexer-monitor",
    "frontend",
    "hasura",
    "snapshot-gateway",
    "snapshot-publisher",
    "snapshot-monitor",
    "rpc-cache",
  ];
  for (const name of imageNames) {
    assert(
      scripts["build:docker"]
        .split(" && ")
        .includes(`pnpm run build:docker:${name}`)
    );
    assert(validator.includes(name));
    assert(imageJob.strategy.matrix.include.some((row) => row.image === name));
  }
  for (const name of imageNames) {
    assert(existsSync(`Dockerfile-${name}`));
  }
  assert.equal(
    scripts["build:docker:indexer-monitor"],
    "node scripts/container.mjs build -f Dockerfile-indexer-monitor -t protocol-visualizer/indexer-monitor:local ."
  );
  assert.equal(imageJob.strategy["fail-fast"], false);
  assert.equal(
    steps.find((step) => step.id === "build").run.trim(),
    "pnpm run build:docker:${{ matrix.image }}"
  );
  const scan = steps.find((step) => step.name === "Scan application image");
  assert.equal(scan.run.trim(), "pnpm run scan:docker -- ${{ matrix.image }}");
  assert.equal(
    scan.if,
    "${{ !cancelled() && steps.build.outcome == 'success' }}"
  );
  const advisory = steps.find(
    (step) => step.name === "Report unfixed vulnerabilities"
  );
  assert.equal(
    advisory.run.trim(),
    "pnpm run scan:docker -- ${{ matrix.image }} --unfixed"
  );
  assert.equal(advisory.if, scan.if);
  assert.equal(advisory["continue-on-error"], undefined);
  assert.equal(advisory.id, "advisory");
  const upload = steps.find((step) => step.name === "Upload advisory report");
  assert.match(upload.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(
    upload.if,
    "${{ !cancelled() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository }}"
  );
  assert.equal(upload.with.name, "unfixed-image-${{ matrix.image }}");
  assert.equal(
    upload.with.path,
    "${{ runner.temp }}/unfixed-${{ matrix.image }}.md"
  );
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.overwrite, true);
  assert.equal(upload["continue-on-error"], true);
  assert.equal(
    imageJob.outputs["expected-reports"],
    "${{ strategy.job-total }}"
  );
  assert.equal(
    workflow.on.workflow_call.outputs["expected-reports"].value,
    "${{ jobs.images.outputs.expected-reports }}"
  );
  const incomplete = steps.find(
    (step) => step.name === "Record incomplete advisory scan"
  );
  assert.equal(
    incomplete.if,
    "${{ !cancelled() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && steps.advisory.outcome != 'success' }}"
  );
  assert(!workflow.on.pull_request);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.on.schedule, [{ cron: "0 0 * * *" }]);
  const dockerfileScan = steps.find((step) => step.name === "Check Dockerfile");
  assert.equal(
    dockerfileScan.run.trim(),
    "trivy config --severity MEDIUM,HIGH,CRITICAL --exit-code 1 --file-patterns 'dockerfile:Dockerfile-*' Dockerfile-${{ matrix.image }}"
  );
  assert.equal(
    dockerfileScan.if,
    "${{ !cancelled() && steps.bootstrap.outcome == 'success' }}"
  );
  assert.equal(
    imageJob.strategy.matrix.include.find((row) => row.image === "rpc-cache")
      .name,
    "RPC cache"
  );
  assert(
    steps
      .find((step) => step.id === "companion")
      .run.split(/\r?\n/)
      .some((line) => line.trim() === "pnpm run build:docker:indexer")
  );
  const runtimeScan = steps.find(
    (step) => step.name === "Check runtime image policy"
  );
  assert.equal(runtimeScan.run.trim(), "pnpm run scan:docker:runtime");
  assert.equal(
    runtimeScan.if,
    "${{ !cancelled() && matrix.image == 'rpc-cache' && steps.bootstrap.outcome == 'success' }}"
  );
  const integration = steps.find(
    (step) =>
      step.name === "Required PostgreSQL, cache, reset and docs integration"
  );
  assert.equal(integration.run.trim(), "pnpm test:integration");
  assert.equal(
    integration.if,
    "${{ !cancelled() && matrix.image == 'rpc-cache' && steps.build.outcome == 'success' && steps.companion.outcome == 'success' }}"
  );
  assert.match(validator, /pnpm run "build:docker:\$image"/);
  assert.match(validator, /pnpm run scan:docker -- "\$image"/);
  assert.match(validator, /pnpm run scan:docker:dockerfiles/);
  assert.match(validator, /pnpm run scan:docker:runtime/);
  assert.equal(
    scripts["scan:docker:dockerfiles"],
    "trivy config --severity MEDIUM,HIGH,CRITICAL --exit-code 1 --skip-dirs node_modules --file-patterns 'dockerfile:Dockerfile-*' ."
  );
  assert(Object.hasOwn(workflow.on, "workflow_dispatch"));
  assert(!workflowText.includes("pnpm audit"));
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  assert(!ci.includes("build:docker:"));
});

test("Dependabot treats the snapshot gateway as TypeScript", () => {
  const dependabot = readFileSync(".github/dependabot.yml", "utf8");
  assert.match(
    dependabot,
    /package-ecosystem: "npm"\s+directory: "\/apps\/snapshot-gateway"/
  );
});

test("Dependency audit skips fork PRs and uses the pinned action for same-repository PRs", () => {
  const auditWorkflow = readFileSync(".github/workflows/audit.yml", "utf8");
  const audit = parse(auditWorkflow).jobs.audit;
  assert.equal(
    audit.if,
    "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository"
  );
  const prAudit = audit.steps.find(
    (step) =>
      step.uses ===
      "JamesRobertWiseman/pnpm-audit@ef62519bd4eb8b0b063989599c2ebbf5dd5f5f28"
  );
  assert.equal(prAudit.if, "github.event_name == 'pull_request'");
  assert.equal(prAudit.with.level, "moderate");
  assert.equal(prAudit.with.fails, true);
  const nativeAudit = audit.steps.find(
    (step) => step.run === "pnpm audit --audit-level moderate"
  );
  assert.equal(nativeAudit.if, "github.event_name != 'pull_request'");
  assert(!auditWorkflow.includes("workflow_call:"));
  assert(auditWorkflow.includes("pull_request:"));
  const ciWorkflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert(ciWorkflow.includes("branches: [master]"));
  assert(!ciWorkflow.includes("uses: ./.github/workflows/audit.yml"));
  assert(auditWorkflow.includes("branches: [master]"));
  assert.deepEqual(parse(auditWorkflow).on.schedule, [{ cron: "0 0 * * *" }]);
});

test("Compose includes the Railway-like snapshot services", () => {
  const compose = readFileSync("docker-compose.yml", "utf8");
  for (const service of [
    "postgres:",
    "rpc-cache:",
    "rpc-cache-postgres:",
    "hasura:",
    "indexer:",
    "minio:",
    "minio-create-bucket:",
    "snapshot-gateway:",
    "snapshot-publisher:",
    "snapshot-publisher-sample:",
    "snapshot-monitor:",
    "frontend:",
  ]) {
    assert(compose.includes(service));
  }
  assert(compose.includes("Dockerfile-snapshot-monitor"));
  assert(compose.includes("http://hasura:8080/v1/graphql"));
  assert(compose.includes("http://localhost:8082"));
  const services = parse(compose).services;
  const live = services["snapshot-publisher"].environment;
  const sample = services["snapshot-publisher-sample"].environment;
  for (const name of [
    "RAILWAY_ENVIRONMENT_NAME",
    "DISCORD_WEBHOOK_URL_PREVIEW",
  ])
    assert.equal(sample[name], live[name], name);
});

test("Compose requires Envio API token, Etherscan key, and RPC URLs for local indexer runs", () => {
  const compose = readFileSync("docker-compose.yml", "utf8");
  const sampleEnv = readFileSync(".env.compose.sample", "utf8");
  const localDocs = readFileSync("docs/local-stack.md", "utf8");
  const indexerDocs = readFileSync("apps/indexer/README.md", "utf8");
  const railwayDocs = readFileSync("docs/railway-self-hosting.md", "utf8");

  assert(compose.includes("ENVIO_API_TOKEN: ${ENVIO_API_TOKEN:?"));
  for (const chainId of [
    "1",
    "10",
    "42161",
    "421614",
    "84532",
    "4663",
    "8453",
    "80094",
    "11155111",
  ]) {
    assert(
      compose.includes(
        `ENVIO_RPC_URL_${chainId}: http://rpc-cache:4000/pv/evm/${chainId}`
      )
    );
    assert(compose.includes(`Set UPSTREAM_RPC_URL_${chainId} in .env`));
    assert(sampleEnv.includes(`UPSTREAM_RPC_URL_${chainId}=`));
    assert(localDocs.includes(`UPSTREAM_RPC_URL_${chainId}`));
  }
  assert(compose.includes("ETHERSCAN_API_KEY: ${ETHERSCAN_API_KEY:?"));
  assert(compose.includes("Set ETHERSCAN_API_KEY in .env"));
  assert(compose.includes("ENVIO_RPC_MODE: ${ENVIO_RPC_MODE:-}"));
  assert(compose.includes('PORT: "8080"'));
  assert(sampleEnv.includes("ENVIO_API_TOKEN=CHANGEME"));
  assert(sampleEnv.includes("ETHERSCAN_API_KEY="));
  assert(sampleEnv.includes("# ENVIO_RPC_MODE="));
  assert(localDocs.includes("fails early"));
  assert(localDocs.includes("token, Etherscan key, and RPC URLs"));
  assert(indexerDocs.includes("required by the local Docker"));
  assert(indexerDocs.includes("repository root `.env`"));
  assert(indexerDocs.includes("PORT=9898"));
  assert(indexerDocs.includes("indexer.railway.internal:9898/metrics"));
  assert(sampleEnv.includes("PORT=9898"));
  assert(railwayDocs.includes("ENVIO_API_TOKEN=<envio-api-token>"));
  assert(railwayDocs.includes("ETHERSCAN_API_KEY=<etherscan-api-key>"));
  assert(railwayDocs.includes("PORT=8080"));
  assert(railwayDocs.includes("hasura.railway.internal:8080"));
  assert(railwayDocs.includes("PORT=9898"));
  assert(railwayDocs.includes("INDEXER_METRICS_URL"));
  assert(railwayDocs.includes("indexer.railway.internal:9898"));
});

test("Env samples and docs keep optional variables commented", () => {
  const composeSample = readFileSync(".env.compose.sample", "utf8");
  const indexerSample = readFileSync("apps/indexer/.env.sample", "utf8");
  const publisherDocs = readFileSync(
    "apps/snapshot-publisher/README.md",
    "utf8"
  );
  const gatewayDocs = readFileSync("apps/snapshot-gateway/README.md", "utf8");
  const monitorDocs = readFileSync("apps/snapshot-monitor/README.md", "utf8");
  const railwayDocs = readFileSync("docs/railway-self-hosting.md", "utf8");

  for (const content of [
    composeSample,
    indexerSample,
    publisherDocs,
    gatewayDocs,
    monitorDocs,
    railwayDocs,
  ]) {
    assert(content.includes("Required"));
    assert(content.includes("Optional"));
  }

  assert(composeSample.includes("ENVIO_API_TOKEN=CHANGEME"));
  assert(composeSample.includes("\nDISCORD_WEBHOOK_URL="));
  assert(composeSample.includes("# SNAPSHOT_CHAIN_IDS="));
  assert(indexerSample.includes("HASURA_GRAPHQL_ENDPOINT="));
  assert(indexerSample.includes("# ENVIO_API_TOKEN="));
  assert(indexerSample.includes("# ENVIO_PG_SCHEMA="));
  assert(publisherDocs.includes("# INDEXER_DEPLOYMENT_ID="));
  assert(publisherDocs.includes("\nDISCORD_WEBHOOK_URL="));
  assert(publisherDocs.includes("indexer.PORT=9898"));
  assert(gatewayDocs.includes("# PORT=8080"));
  assert(monitorDocs.includes("indexer.PORT=9898"));
  assert(monitorDocs.includes("# MONITOR_STALE_CHAIN_HOURS=24"));
  assert(railwayDocs.includes("# ENVIO_RPC_MODE="));
});

test("every local Compose host binding is explicitly loopback-only", () => {
  function assertLoopbackPorts(compose) {
    let bindings = 0;
    for (const [name, service] of Object.entries(
      parse(compose, { merge: true }).services
    ))
      for (const port of service.ports ?? []) {
        bindings += 1;
        assert(
          typeof port === "string"
            ? /^(127\.0\.0\.1|\[::1\]):/.test(port)
            : ["127.0.0.1", "::1"].includes(port?.host_ip),
          `${name}: ${JSON.stringify(port)} must bind loopback explicitly`
        );
      }
    assert(bindings > 0);
  }
  assertLoopbackPorts(readFileSync("docker-compose.yml", "utf8"));
  assertLoopbackPorts(`services:
  local:
    ports: ["127.0.0.1:8080:80", {target: 80, published: 8081, host_ip: "::1"}]
`);
  assert.throws(
    () =>
      assertLoopbackPorts(`services:
  local:
    ports: ["127.0.0.1:8080:80"]
  unbound:
    ports: ["8080:80"]
`),
    /unbound:.*must bind loopback explicitly/
  );
  assert.throws(
    () =>
      assertLoopbackPorts(`services:
  unbound:
    ports: [{target: 80, published: 8080}]
`),
    /unbound:.*must bind loopback explicitly/
  );
});

test("fresh local PG18 volumes use the official image parent mount and versioned names", () => {
  const compose = readFileSync("docker-compose.yml", "utf8");
  const ref =
    "postgres:18.6-alpine3.24@sha256:9ba53c7d41ea093baf5c1ba635ba5434c4f979880527d49bb7d9237d3193085b";
  assert.equal(compose.split(ref).length - 1, 2);
  assert(compose.includes("postgres18-data:/var/lib/postgresql"));
  assert(compose.includes("rpc-cache-postgres18-data:/var/lib/postgresql"));
  assert.equal(
    compose.match(/PGDATA: \/var\/lib\/postgresql\/18\/docker/g).length,
    2
  );
  assert(!compose.includes("postgres:17"));
});

test("Compose third-party images are pinned by digest", () => {
  const compose = readFileSync("docker-compose.yml", "utf8");
  const imageLines = compose
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("image: "));
  for (const line of imageLines) {
    assert.match(line, /@sha256:[a-f0-9]{64}$/);
  }
});

test("Docker context excludes local, generated, and secret-prone artifacts", () => {
  const dockerignore = readFileSync(".dockerignore", "utf8").split(/\r?\n/);
  for (const pattern of [
    ".pnpm-store",
    "**/.pnpm-store",
    ".envio",
    "**/.envio",
    ".env",
    ".env.*",
    "**/.env",
    "**/.env.*",
    "build",
    "**/build",
    "**/dist",
    "coverage",
    "**/coverage",
    "**/.gitignore",
    "**/.dockerignore",
    "**/README.md",
    ".github",
    ".vscode",
    "apps/indexer/scripts/*.test.mjs",
  ]) {
    assert(
      dockerignore.includes(pattern),
      `.dockerignore should include ${pattern}`
    );
  }
});

test("Snapshot packages publish only runtime files", () => {
  assert.deepEqual(readJson("apps/snapshot-gateway/package.json").files, [
    "dist/src",
    "openapi.json",
    "index.html",
  ]);
  for (const packagePath of [
    "apps/snapshot-publisher/package.json",
    "apps/snapshot-monitor/package.json",
    "packages/snapshot-artifacts/package.json",
  ]) {
    assert.deepEqual(readJson(packagePath).files, ["dist/src"]);
  }
});

test("Dockerfiles remove package managers from runtime images", () => {
  for (const dockerfile of [
    "Dockerfile-snapshot-gateway",
    "Dockerfile-snapshot-publisher",
    "Dockerfile-snapshot-monitor",
  ]) {
    const content = dockerfileContent(dockerfile);
    assert(content.includes("@sha256:"));
    for (const artifact of [
      "/usr/local/lib/node_modules/corepack",
      "/usr/local/lib/node_modules/npm",
      "/usr/local/bin/corepack",
      "/usr/local/bin/npm",
      "/usr/local/bin/npx",
      "/usr/local/bin/pnpm",
      "/usr/local/bin/pnpx",
    ]) {
      assert(
        content.includes(artifact),
        `${dockerfile} should remove ${artifact}`
      );
    }
    assert(
      !content.includes('CMD ["pnpm"'),
      `${dockerfile} should not use pnpm as runtime command`
    );
  }

  const indexer = dockerfileContent("Dockerfile-indexer");
  assert.match(
    indexer,
    /^FROM node:\d+\.\d+\.\d+-trixie-slim@sha256:[0-9a-f]{64} AS base$/m
  );
  assert.match(indexer, /^FROM base AS runtime$/m);
  assert.match(
    indexer,
    /--only-upgrade\s+\\\s+libc-bin libc6 libssl3t64 libzstd1 openssl-provider-legacy/
  );
  for (const tool of [
    "npm",
    "npx",
    "corepack",
    "pnpm",
    "pnpx",
    "yarn",
    "yarnpkg",
  ]) {
    assert(
      indexer.includes(`/usr/local/bin/${tool}`),
      `Dockerfile-indexer must remove ${tool}`
    );
  }
  assert.match(indexer, /^USER nonroot$/m);
  assert.match(indexer, /useradd --uid 65532 --gid 65532/);
  assert(
    !indexer.includes('CMD ["pnpm"'),
    "Dockerfile-indexer should not use pnpm as runtime command"
  );
});

test("Indexer monitor image deploys only its production app on the pinned non-root Node base", () => {
  const content = dockerfileContent("Dockerfile-indexer-monitor");
  const stages = content.split(/(?=^FROM\b)/m);
  const [base] = stages;
  const build = stages.find((stage) => /^FROM base AS build$/m.test(stage));
  const runtime = stages.find((stage) => /^FROM base AS runtime$/m.test(stage));
  assert.match(
    base,
    /^FROM node:\d+\.\d+\.\d+-alpine\d+\.\d+@sha256:[0-9a-f]{64} AS base$/m
  );
  assert(build);
  assert(runtime);
  assert.match(
    build,
    /^COPY apps\/indexer-monitor\/src apps\/indexer-monitor\/src$/m
  );
  assert.doesNotMatch(build, /^COPY\s+.*(?:apps\/indexer\/|packages\/)/m);
  assert.match(
    build,
    /^RUN pnpm install --frozen-lockfile --filter indexer-monitor$/m
  );
  assert.match(build, /^RUN pnpm --filter indexer-monitor build$/m);
  assert.match(
    build,
    /^RUN pnpm --filter indexer-monitor deploy --prod \/deploy$/m
  );
  assert.match(base, /^WORKDIR \/app$/m);
  assert.deepEqual(runtime.match(/^COPY\s+.+$/gm), [
    "COPY --from=build --chown=node:node /deploy /app",
  ]);
  assert.match(runtime, /^USER node$/m);
  assert.match(runtime, /^CMD \["node", "dist\/monitor-indexer\.js"\]$/m);
  assert.match(runtime, /\brm -rf \/usr\/local\/lib\/node_modules\b/);
  assert.doesNotMatch(runtime, /^(?:ADD|ENTRYPOINT|EXPOSE)\b/m);
  assert.doesNotMatch(
    runtime,
    /\b(?:apk\s+add|corepack\s+(?:enable|prepare)|(?:npm|pnpm|yarn)\s+(?:ci|install|add))\b/
  );

  const app = readJson("apps/indexer-monitor/package.json");
  assert.deepEqual(Object.keys(app.dependencies), ["@aws-sdk/client-s3"]);
  assert.deepEqual(app.files, ["dist"]);
  assert.equal(app.scripts.start, "node dist/monitor-indexer.js");
  assert.equal(app.scripts["lint:check"], "biome lint . --error-on-warnings");
  assert.equal(app.scripts.build, "tsc");
  assert.equal(app.scripts.typecheck, "tsc --noEmit");
  assert.equal(app.scripts.test, "node --test test/*.test.mjs");
});

test("Snapshot service Dockerfiles prune source and test artifacts", () => {
  for (const [dockerfile, app] of [
    ["Dockerfile-snapshot-gateway", "snapshot-gateway"],
    ["Dockerfile-snapshot-publisher", "snapshot-publisher"],
    ["Dockerfile-snapshot-monitor", "snapshot-monitor"],
  ]) {
    const content = dockerfileContent(dockerfile);
    assert(content.includes("pnpm deploy --legacy"));
    for (const artifact of [
      `/deploy/${app}/node_modules/.modules.yaml`,
      `/deploy/${app}/node_modules/.pnpm/lock.yaml`,
      `find /deploy/${app} -type f -name "*.d.ts" -delete`,
    ]) {
      assert(
        content.includes(artifact),
        `${dockerfile} should prune ${artifact}`
      );
    }
  }
});

test("Snapshot monitor runs tests in CI, not during image builds", () => {
  const monitorPackage = readJson("apps/snapshot-monitor/package.json");
  const monitorDockerfile = dockerfileContent("Dockerfile-snapshot-monitor");
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");

  assert.equal(monitorPackage.scripts.build, "tsc");
  assert.equal(monitorPackage.scripts.test, "node --test dist/test/*.test.js");
  const root = readJson("package.json");
  assert(root.scripts.test.startsWith("turbo run test &&"));
  assert(workflow.includes("command: pnpm test"));
  assert.equal(readJson("turbo.json").tasks.test.cache, false);
  assert(workflow.includes("if: matrix.build == true"));
  assert(
    !monitorDockerfile.includes(
      "COPY packages/protocol-config/protocol-chains.json ./packages/protocol-config/protocol-chains.json"
    ),
    "Dockerfile-snapshot-monitor should not copy test-only configuration"
  );
});

test("Frontend and indexer Dockerfiles prune scaffold and local-only files", () => {
  const frontend = dockerfileContent("Dockerfile-frontend");
  assert(frontend.includes("libxml2"));
  assert(frontend.includes("/usr/share/nginx/html/50x.html"));
  assert(existsSync("apps/frontend/public/token.svg"));
  assert(
    readFileSync("apps/frontend/index.html", "utf8").includes("/token.svg")
  );

  const indexer = dockerfileContent("Dockerfile-indexer");
  assert(!indexer.includes("/app/apps/indexer/.env"));
  assert(!indexer.includes("/app/apps/indexer/README.md"));
  assert(!indexer.includes("/app/apps/indexer/scripts/start-envio.test.mjs"));
});

test("Hasura Dockerfile uses targeted package upgrades", () => {
  const hasura = dockerfileContent("Dockerfile-hasura");
  assert(hasura.includes("@sha256:"));
  assert(hasura.includes("--only-upgrade"));
  assert(!hasura.includes("apt-get upgrade"));
  assert(hasura.includes("USER hasura"));
});

test("source commands separate checks, artifact builds and all ordinary tests", () => {
  const { scripts } = readJson("package.json");
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.equal(scripts.build, "turbo run build");
  for (const alias of ["format", "format:check", "lint:fix", "lint:check"])
    assert.equal(scripts[alias], undefined);
  const commands = [...workflow.matchAll(/command: (pnpm [^\n]+)/g)].map(
    (match) => match[1]
  );
  assert.deepEqual(commands, [
    "pnpm check:runtime-versions",
    "pnpm check",
    "pnpm typecheck",
    "pnpm build",
    "pnpm test",
  ]);
  assert(workflow.includes("fail-fast: false"));
  assert(workflow.includes("if: matrix.codegen == true"));
  assert(workflow.includes("if: matrix.build == true"));
  for (const name of [
    "indexer",
    "indexer-monitor",
    "snapshot-gateway",
    "snapshot-publisher",
    "snapshot-monitor",
  ])
    assert(readJson(`apps/${name}/package.json`).scripts.test);
  for (const name of ["snapshot-artifacts", "contract-abis"])
    assert(readJson(`packages/${name}/package.json`).scripts.test);
  for (const task of ["test:config", "check:abis"])
    assert(scripts.test.includes(task));
  assert(
    scripts.test.includes(
      "env SNAPSHOT_OUTPUT_DIR=/tmp/protocol-visualizer-snapshots SNAPSHOT_SOURCE=sample pnpm --filter snapshot-publisher start"
    )
  );
  assert(!scripts.test.includes("generate:snapshots:local"));
  const gateway = readJson("apps/snapshot-gateway/package.json").scripts;
  assert.equal(
    gateway.build,
    "tsc && node dist/scripts/generate-openapi.js --check"
  );
  assert.equal(
    gateway["generate:openapi"],
    "pnpm --filter @protocol-visualizer/snapshot-artifacts build && tsc && node dist/scripts/generate-openapi.js"
  );
  for (const file of [
    "apps/indexer/package.json",
    "packages/contract-abis/package.json",
  ])
    assert.equal(readJson(file).scripts.build, undefined);
  for (const name of [
    "snapshot-gateway",
    "snapshot-publisher",
    "snapshot-monitor",
  ])
    assert(
      !readJson(`apps/${name}/package.json`).scripts.build.includes("--test")
    );
  assert(
    !readJson(
      "packages/snapshot-artifacts/package.json"
    ).scripts.build.includes("--test")
  );
});

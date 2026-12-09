import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import {
  createRailwayContext,
  database,
  image,
  redis,
  service,
} from "railway/iac";
import { parse } from "yaml";
import { defineInfrastructure } from "../.railway/railway.ts";
import { ownedImages } from "../scripts/container.mjs";
import {
  imageInventory,
  runtimeImageInventory,
} from "../scripts/runtime-image-inventory.mjs";

function fixture(t) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "pv-scan-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, "node_modules"));
  for (const dependency of ["railway", "yaml"])
    symlinkSync(
      realpathSync(new URL(`../node_modules/${dependency}`, import.meta.url)),
      path.join(directory, "node_modules", dependency),
      "dir"
    );
  for (const file of [
    "scripts/scan-container.mjs",
    "scripts/container.mjs",
    "scripts/scan-runtime-images.mjs",
    "scripts/runtime-image-inventory.mjs",
    "scripts/validation-evidence.mjs",
    "scripts/validate-images.sh",
    ".railway/railway.ts",
    ".railway/postgres-policy.ts",
    "docker-compose.yml",
    ".trivyignore",
  ]) {
    const target = path.join(directory, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(new URL("../" + file, import.meta.url), target);
  }
  function tool() {
    const fs = require("node:fs"),
      path = require("node:path");
    const name = path.basename(process.argv[1]),
      args = process.argv.slice(2);
    fs.appendFileSync(
      process.env.PV_TEST_LOG,
      JSON.stringify([name, ...args]) + "\n"
    );
    if (name === "railway") process.exit(99);
    if (name === "git") {
      if (args[0] === "rev-parse") console.log("fixture-head");
      process.exit(0);
    }
    if (name === "pnpm") {
      process.exit(
        args[1] === "scan:docker"
          ? Number(process.env.PV_TEST_SCAN_EXIT || 0)
          : 0
      );
    }
    if (process.env.PV_TEST_CONTEXT_PRECEDENCE) {
      if (
        name === "docker" ||
        (name === "trivy" && process.env.CONTAINER_ENGINE === "docker")
      ) {
        const contextEndpoint =
          process.env.DOCKER_CONTEXT === "fixture-context"
            ? "unix:///fixture-context-daemon"
            : "unix:///default-daemon";
        const endpoint =
          name === "docker" && process.env.DOCKER_CONTEXT
            ? contextEndpoint
            : process.env.DOCKER_HOST || contextEndpoint;
        if (endpoint !== "unix:///fixture-context-daemon") process.exit(23);
      } else if (name === "podman" || name === "trivy") {
        if (
          process.env.DOCKER_CONTEXT !== "fixture-context" ||
          process.env.DOCKER_HOST !== "unix:///fixture-other-daemon"
        )
          process.exit(24);
      }
    }
    if (name === "docker" || name === "podman") {
      if (args[0] === "image") {
        if (process.env.PV_TEST_IMAGE_MISSING) process.exit(17);
        console.log(`${name} local tag`);
      }
      process.exit(0);
    }
    fs.mkdirSync(args[args.indexOf("--cache-dir") + 1], { recursive: true });
    if (
      process.env.PV_TEST_SECRET &&
      args[args.indexOf("--scanners") + 1].includes("secret")
    ) {
      console.log("mock secret finding [REDACTED]");
      process.exit(1);
    }
    if (process.env.PV_TEST_SCAN_OUTPUT)
      console.log(process.env.PV_TEST_SCAN_OUTPUT);
    process.exit(Number(process.env.PV_TEST_SCAN_EXIT || 0));
  }
  for (const name of ["docker", "podman", "trivy", "pnpm", "git", "railway"])
    writeFileSync(
      path.join(directory, name),
      "#!" + process.execPath + "\n(" + tool.toString() + ")();",
      { mode: 0o755 }
    );
  const log = path.join(directory, "calls");
  const env = {
    ...process.env,
    PATH: directory,
    CONTAINER_ENGINE: "podman",
    PV_TEST_LOG: log,
  };
  return {
    run: (file, args = [], extra = {}) =>
      spawnSync(process.execPath, [file, ...args], {
        cwd: directory,
        env: { ...env, ...extra },
        encoding: "utf8",
      }),
    pipeline: (extra = {}) =>
      spawnSync("/bin/bash", ["scripts/validate-images.sh"], {
        cwd: directory,
        env: { ...env, PV_VALIDATION_CHILD: "images", ...extra },
        encoding: "utf8",
      }),
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse)
        : [],
    directory,
  };
}

test("offline SDK production/preview inventory covers actual refs without Railway calls", async (t) => {
  const f = fixture(t);
  const result = f.run("scripts/scan-runtime-images.mjs");
  assert.equal(result.status, 0, result.stderr);
  assert(!f.calls().some((c) => c[0] === "railway" || c[0] === "trivy"));
  assert(result.stdout.includes("advisory-provider/not-run:"));
  assert.equal(result.stdout.match(/excluded-local:/g).length, 3);
  const production = await runtimeImageInventory("production");
  const preview = await runtimeImageInventory("preview");
  assert.deepEqual(preview, production);
  assert.equal(production.length, 5);
  const { resources } = await defineInfrastructure(
    createRailwayContext({ environment: "production" })
  );
  const monitor = resources.find(
    (resource) => resource.name === "indexer-monitor"
  );
  assert.equal(monitor.build.dockerfilePath, "Dockerfile-indexer-monitor");
  assert.deepEqual(imageInventory([monitor], ""), []);
  for (const [name, dockerfilePath] of [
    ["indexer-monitor", "Dockerfile-indexer"],
    ["unknown-service", "Dockerfile-unknown-service"],
  ]) {
    const invalid = {
      ...monitor,
      name,
      build: { ...monitor.build, dockerfilePath },
    };
    assert.throws(() => imageInventory([invalid], ""), /owned image build/);
  }
  const providers = production.filter((row) => row.kind === "provider");
  assert.deepEqual(
    Object.fromEntries(
      providers.map((row) => [row.resources[0], row.reference])
    ),
    {
      Postgres: "ghcr.io/railwayapp-templates/postgres-ssl:18",
      "rpc-cache-postgres":
        "ghcr.io/railwayapp-templates/postgres-ssl:18@sha256:4fc833b43d2aaf6ecc9b18615f5533602b723a32d0e2efe2dae8ca0f7217c863",
    }
  );
  const { services } = parse(readFileSync("docker-compose.yml", "utf8"), {
    merge: true,
  });
  const expected = new Set(
    Object.values(services)
      .map((service) => service.image)
      .filter(Boolean)
  );
  for (const { reference } of providers) expected.add(reference);
  assert.deepEqual(new Set(production.map((row) => row.reference)), expected);
  assert.equal(imageInventory([redis("cache")], "")[0].kind, "owned");
  const providerRepo = "ghcr.io/railwayapp-templates/postgres-ssl";
  for (const ref of [
    ...providers.map((row) => row.reference),
    `${providerRepo}@sha256:${"ab".repeat(32)}`,
  ]) {
    assert.equal(
      imageInventory([database("db", "postgres", { image: ref })], "")[0].kind,
      "provider"
    );
    assert.equal(
      imageInventory(
        [
          database("db", "postgres", { image: ref }),
          service("mirror", { source: image(ref) }),
        ],
        ""
      )[0].kind,
      "owned"
    );
  }
  assert.equal(
    imageInventory([database("db", "postgres", { image: providerRepo })], "")[0]
      .kind,
    "owned"
  );
  assert.throws(
    () => imageInventory([service("unsupported")], ""),
    /Unsupported/
  );
  assert.throws(
    () =>
      imageInventory(
        [service("unbuilt", { source: { type: "github", repo: "elsewhere" } })],
        ""
      ),
    /owned image build/
  );
});

test("Compose image inventory reads equivalent plain and quoted YAML scalars", () => {
  const reference = "postgres:18.6-alpine3.24";
  for (const quote of ["", "'", '"']) {
    const compose = `services:\n  postgres:\n    image: ${quote}${reference}${quote}\n`;
    assert.deepEqual(
      imageInventory([], compose).map((row) => row.reference),
      [reference]
    );
  }
});

test("owned scans use the selected context without changing Podman selection", (t) => {
  for (const engine of ["docker", "podman"]) {
    const f = fixture(t);
    const result = f.run("scripts/scan-container.mjs", ["hasura"], {
      CONTAINER_ENGINE: engine,
      DOCKER_CONTEXT: "fixture-context",
      DOCKER_HOST: "unix:///fixture-other-daemon",
      PV_TEST_CONTEXT_PRECEDENCE: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    const [inspect, scan] = f.calls();
    assert.equal(inspect[0], engine);
    assert.equal(scan[scan.indexOf("--image-src") + 1], engine);
  }
});

test("owned scans use local tags and leave unfixed filtering to Trivy config", (t) => {
  const f = fixture(t);
  const result = f.run("scripts/scan-container.mjs", ["hasura"], {
    TRIVY_FORMAT: "json",
  });
  assert.equal(result.status, 0, result.stderr);
  const [inspect, scan] = f.calls();
  assert.equal(
    inspect[0],
    "podman",
    "honor the selected engine when both have the local tag"
  );
  assert.equal(inspect[3], "protocol-visualizer/hasura:local");
  assert.equal(scan.at(-1), "protocol-visualizer/hasura:local");
  assert.equal(scan[scan.indexOf("--image-src") + 1], "podman");
  assert(!f.calls().some((call) => call[0] === "docker"));
  assert(!scan.some((arg) => arg.startsWith("--ignore-unfixed")));
  assert.equal(scan[scan.indexOf("--scanners") + 1], "vuln,secret");
  assert.equal(scan[scan.indexOf("--image-config-scanners") + 1], "secret");
  assert.equal(scan[scan.indexOf("--format") + 1], "table");
  assert(!f.calls().some((c) => c.includes("save") || c.includes("--input")));
  for (const name of ["frontend", "indexer", "indexer-monitor"]) {
    const negative = fixture(t);
    assert.equal(
      negative.run("scripts/scan-container.mjs", [name], {
        PV_TEST_SECRET: "1",
      }).status,
      1
    );
    const negativeScan = negative.calls().at(-1);
    assert.equal(negativeScan.at(-1), `protocol-visualizer/${name}:local`);
    assert(!negativeScan.some((arg) => arg.startsWith("--ignore-unfixed")));
    assert.equal(negativeScan[negativeScan.indexOf("--exit-code") + 1], "1");
  }
  const missing = fixture(t);
  assert.equal(
    missing.run("scripts/scan-container.mjs", ["indexer"], {
      PV_TEST_IMAGE_MISSING: "1",
    }).status,
    17
  );
  assert(!missing.calls().some((c) => c[0] === "trivy"));
  const external = fixture(t);
  writeFileSync(
    path.join(external.directory, ".railway/railway.ts"),
    'import { redis } from "railway/iac"; export const defineInfrastructure = () => ({ resources: [redis("cache")] });'
  );
  assert.equal(
    external.run("scripts/scan-runtime-images.mjs", [], {
      PV_TEST_SECRET: "1",
    }).status,
    1
  );
  const externalScan = external.calls().find((c) => c[0] === "trivy");
  assert(!externalScan.some((arg) => arg.startsWith("--ignore-unfixed")));
  assert.equal(
    externalScan[externalScan.indexOf("--scanners") + 1],
    "vuln,secret"
  );
  assert.equal(externalScan[externalScan.indexOf("--exit-code") + 1], "1");
  assert.equal(
    externalScan[externalScan.indexOf("--image-config-scanners") + 1],
    "secret"
  );
});

test("unfixed owned image report shows advisory findings in CI without weakening the blocking scan", (t) => {
  const f = fixture(t);
  const summary = path.join(f.directory, "summary.md");
  const nativeReport = "CVE-2000-0001 | HIGH | fixture-package | <no fix>\n";
  const result = f.run("scripts/scan-container.mjs", ["hasura", "--unfixed"], {
    GITHUB_STEP_SUMMARY: summary,
    PV_TEST_SCAN_OUTPUT: nativeReport,
    PV_TEST_SCAN_EXIT: "2",
    PV_TEST_SECRET: "1",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CVE-2000-0001/);
  assert.match(
    result.stdout,
    /::warning title=Unfixed image vulnerabilities::hasura:%0ACVE-2000-0001/
  );
  const [inspect, scan] = f.calls();
  assert.equal(inspect[3], "protocol-visualizer/hasura:local");
  assert.equal(scan.at(-1), "protocol-visualizer/hasura:local");
  assert.equal(scan[scan.indexOf("--image-src") + 1], "podman");
  assert.equal(scan[scan.indexOf("--scanners") + 1], "vuln");
  assert.equal(scan[scan.indexOf("--format") + 1], "template");
  assert.match(scan[scan.indexOf("--template") + 1], /\.VulnerabilityID/);
  assert(scan.includes("--ignore-unfixed=false"));
  assert.equal(scan[scan.indexOf("--ignore-status") + 1], "fixed");
  assert.equal(scan[scan.indexOf("--exit-code") + 1], "2");
  assert(!scan.includes("--image-config-scanners"));
  assert.match(
    readFileSync(summary, "utf8"),
    /Unfixed vulnerabilities \(advisory\)[\s\S]*CVE-2000-0001 \| HIGH \| fixture-package \| &lt;no fix&gt;/
  );

  const clean = fixture(t);
  const cleanSummary = path.join(clean.directory, "summary.md");
  const cleanResult = clean.run(
    "scripts/scan-container.mjs",
    ["hasura", "--unfixed"],
    {
      GITHUB_STEP_SUMMARY: cleanSummary,
      PV_TEST_SCAN_OUTPUT: "Total: 0",
    }
  );
  assert.equal(cleanResult.status, 0, cleanResult.stderr);
  assert.doesNotMatch(cleanResult.stdout, /::warning/);
  assert.match(
    readFileSync(cleanSummary, "utf8"),
    /No unfixed vulnerabilities/
  );

  const failed = fixture(t);
  const failureSummary = path.join(failed.directory, "summary.md");
  const failure = failed.run(
    "scripts/scan-container.mjs",
    ["hasura", "--unfixed"],
    {
      GITHUB_STEP_SUMMARY: failureSummary,
      PV_TEST_SCAN_EXIT: "42",
    }
  );
  assert.equal(failure.status, 42);
  assert(
    !existsSync(failureSummary),
    "failed scans must not report advisory success"
  );
});

test("advisory PR comment reports current unfixed findings without executing PR code", async () => {
  const workflow = parse(
    readFileSync(".github/workflows/unfixed-image-advisories.yml", "utf8")
  );
  const job = workflow.jobs.comment;
  assert.equal(job["continue-on-error"], true);
  assert.deepEqual(job.permissions, {
    actions: "read",
    checks: "read",
    "pull-requests": "write",
  });
  assert.equal(job.steps.length, 1);
  const script = job.steps[0].with.script;
  const repository = "fixture/protocol-visualizer";
  const sha = "fixture-head";
  const run = {
    event: "pull_request",
    head_repository: { full_name: repository },
    head_sha: sha,
    head_branch: "fixture-branch",
    status: "completed",
    conclusion: "success",
    id: 44,
    html_url: "https://github.com/fixture/protocol-visualizer/actions/runs/44",
  };
  const pr = {
    number: 12,
    state: "open",
    head: { sha, ref: "fixture-branch", repo: { full_name: repository } },
    base: { repo: { full_name: repository } },
  };
  const names = [
    "RPC cache",
    "Indexer",
    "Indexer monitor",
    "Frontend",
    "Hasura",
    "Snapshot gateway",
    "Snapshot publisher",
    "Snapshot monitor",
  ];
  const jobs = names.map((name, id) => ({
    id,
    name: `${name} image`,
    steps: [{ name: "Report unfixed vulnerabilities", conclusion: "success" }],
  }));
  const marker = "<!-- unfixed-image-advisories -->";
  async function comment({
    findings = true,
    previous = false,
    stale = false,
    fork = false,
    incomplete = false,
    pendingReads = 0,
  } = {}) {
    const writes = [];
    let runReads = 0;
    const github = {
      rest: {
        pulls: {
          get: async () => ({
            data: stale ? { ...pr, head: { ...pr.head, sha: "newer" } } : pr,
          }),
        },
        actions: {
          listWorkflowRuns: async (args) => {
            assert.equal(args.workflow_id, "security-scan.yml");
            assert.equal(args.head_sha, sha);
            assert.equal(args.event, "pull_request");
            const current =
              runReads++ < pendingReads
                ? { ...run, status: "in_progress" }
                : run;
            return { data: { workflow_runs: [current] } };
          },
          listJobsForWorkflowRun: "jobs",
        },
        checks: { listAnnotations: "annotations" },
        issues: {
          listComments: "comments",
          createComment: async (args) => writes.push(["create", args]),
          updateComment: async (args) => writes.push(["update", args]),
        },
      },
      paginate: async (method, args) => {
        switch (method) {
          case "jobs":
            assert.equal(args.run_id, 44);
            return incomplete ? jobs.slice(0, -1) : jobs;
          case "annotations":
            return findings && args.check_run_id === 1
              ? [
                  {
                    annotation_level: "warning",
                    title: "Unfixed image vulnerabilities",
                    message: "CVE-2000-0001 | HIGH | fixture-package | <1>",
                  },
                ]
              : [
                  {
                    annotation_level: "warning",
                    title: "Unrelated warning",
                    message: "do not report",
                  },
                ];
          case "comments":
            return previous
              ? [
                  {
                    id: 99,
                    user: { login: "github-actions[bot]" },
                    body: marker,
                  },
                ]
              : [];
          default:
            assert.fail(`unexpected API ${method}`);
        }
      },
    };
    await vm.runInNewContext(`(async () => {${script}\n})()`, {
      github,
      setTimeout: (resolve) => resolve(),
      context: {
        repo: { owner: "fixture", repo: "protocol-visualizer" },
        eventName: "pull_request",
        payload: {
          pull_request: fork
            ? { ...pr, head: { ...pr.head, repo: { full_name: "fork/repo" } } }
            : pr,
        },
      },
    });
    return writes;
  }
  const [[operation, created]] = await comment();
  assert.equal(operation, "create");
  assert.equal(created.issue_number, 12);
  assert.match(created.body, /fixture-head/);
  assert.match(created.body, /CVE-2000-0001.*&lt;1&gt;/);
  assert.doesNotMatch(created.body, /do not report/);
  assert.equal((await comment({ pendingReads: 135 }))[0][0], "create");
  await assert.rejects(
    comment({ pendingReads: 240 }),
    /timed out waiting for image CI/
  );
  assert.deepEqual(await comment({ findings: false }), []);
  assert.deepEqual(await comment({ stale: true }), []);
  assert.deepEqual(await comment({ fork: true }), []);
  const [[update, updated]] = await comment({
    findings: false,
    previous: true,
    incomplete: true,
  });
  assert.equal(update, "update");
  assert.equal(updated.comment_id, 99);
  assert.match(
    updated.body,
    /No unfixed findings in the completed advisory scans/
  );
  assert.match(updated.body, /did not complete for: Snapshot monitor/);
});

test("provider native reporting is remote/advisory, but execution errors fail", (t) => {
  const f = fixture(t);
  const result = f.run("scripts/scan-runtime-images.mjs", ["--provider"], {
    PV_VALIDATION_CHILD: "",
    TRIVY_FORMAT: "json",
  });
  assert.equal(result.status, 0, result.stderr);
  assert(result.stdout.includes("Validation finished (exit 0); evidence:"));
  const scans = f.calls().filter((call) => call[0] === "trivy");
  assert.deepEqual(scans.map((scan) => scan.at(-1)).sort(), [
    "ghcr.io/railwayapp-templates/postgres-ssl:18",
    "ghcr.io/railwayapp-templates/postgres-ssl:18@sha256:4fc833b43d2aaf6ecc9b18615f5533602b723a32d0e2efe2dae8ca0f7217c863",
  ]);
  for (const scan of scans) {
    for (const [flag, value] of [
      ["--image-src", "remote"],
      ["--format", "table"],
      ["--scanners", "vuln"],
      ["--exit-code", "0"],
    ])
      assert.equal(scan[scan.indexOf(flag) + 1], value);
    assert(scan.includes("--ignore-unfixed=false"));
    assert(!scan.includes("--image-config-scanners"));
  }
  const failure = fixture(t);
  assert.equal(
    failure.run("scripts/scan-runtime-images.mjs", ["--provider"], {
      PV_VALIDATION_CHILD: "",
      PV_TEST_SCAN_EXIT: "42",
    }).status,
    42
  );
});

test("image validation builds and scans all local tags and preserves fail-fast policy", (t) => {
  const f = fixture(t);
  const result = f.pipeline();
  assert.equal(result.status, 0, result.stderr);
  const images = [
    "rpc-cache",
    "indexer",
    "indexer-monitor",
    "frontend",
    "hasura",
    "snapshot-gateway",
    "snapshot-publisher",
    "snapshot-monitor",
  ];
  assert.deepEqual(ownedImages, images);
  const builds = images.map((image) => [
    "pnpm",
    "run",
    `build:docker:${image}`,
  ]);
  assert.deepEqual(f.calls(), [
    ...builds,
    ...images.map((image) => ["pnpm", "run", "scan:docker", "--", image]),
    ["pnpm", "run", "scan:docker:dockerfiles"],
    ["pnpm", "run", "scan:docker:runtime"],
  ]);
  const failure = fixture(t);
  assert.equal(failure.pipeline({ PV_TEST_SCAN_EXIT: "43" }).status, 43);
  assert.deepEqual(failure.calls(), [
    ...builds,
    ["pnpm", "run", "scan:docker", "--", "rpc-cache"],
  ]);
});

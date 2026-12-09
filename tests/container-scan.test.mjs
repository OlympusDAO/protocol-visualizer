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
import { createRequire } from "node:module";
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
    GITHUB_EVENT_NAME: "pull_request",
    RUNNER_TEMP: f.directory,
    PV_TEST_SCAN_OUTPUT: nativeReport,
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
  assert.equal(scan[scan.indexOf("--exit-code") + 1], "0");
  assert(!scan.includes("--image-config-scanners"));
  assert.match(
    readFileSync(summary, "utf8"),
    /Unfixed vulnerabilities \(advisory\)[\s\S]*CVE-2000-0001 \| HIGH \| fixture-package \| &lt;no fix&gt;/
  );
  const report = readFileSync(
    path.join(f.directory, "unfixed-hasura.md"),
    "utf8"
  );
  assert.match(report, /^### hasura\n\nTrivy reported unfixed vulnerabilities/);
  assert.match(
    report,
    /CVE-2000-0001 \| HIGH \| fixture-package \| &lt;no fix&gt;/
  );

  const long = fixture(t);
  const longSummary = path.join(long.directory, "summary.md");
  const longResult = long.run(
    "scripts/scan-container.mjs",
    ["hasura", "--unfixed"],
    {
      GITHUB_STEP_SUMMARY: longSummary,
      GITHUB_EVENT_NAME: "pull_request",
      RUNNER_TEMP: long.directory,
      PV_TEST_SCAN_OUTPUT: nativeReport.repeat(100),
    }
  );
  assert.equal(longResult.status, 0, longResult.stderr);
  const excerpt = readFileSync(
    path.join(long.directory, "unfixed-hasura.md"),
    "utf8"
  );
  assert.match(excerpt, /Report truncated; see job summary/);
  assert(excerpt.length < 4300);
  assert(readFileSync(longSummary, "utf8").length > excerpt.length);

  const clean = fixture(t);
  const cleanSummary = path.join(clean.directory, "summary.md");
  const cleanResult = clean.run(
    "scripts/scan-container.mjs",
    ["hasura", "--unfixed"],
    {
      GITHUB_STEP_SUMMARY: cleanSummary,
      GITHUB_EVENT_NAME: "pull_request",
      RUNNER_TEMP: clean.directory,
    }
  );
  assert.equal(cleanResult.status, 0, cleanResult.stderr);
  assert.doesNotMatch(cleanResult.stdout, /::warning/);
  assert.match(
    readFileSync(cleanSummary, "utf8"),
    /No unfixed vulnerabilities/
  );
  assert.match(
    readFileSync(path.join(clean.directory, "unfixed-hasura.md"), "utf8"),
    /^### hasura\n\nNo unfixed vulnerabilities/
  );

  // A Go runtime crash can also return 2, even after partial output.
  for (const [status, output] of [
    [1, ""],
    [2, ""],
    [2, nativeReport],
    [42, ""],
  ]) {
    const failed = fixture(t);
    const failureSummary = path.join(failed.directory, "summary.md");
    const failure = failed.run(
      "scripts/scan-container.mjs",
      ["hasura", "--unfixed"],
      {
        GITHUB_STEP_SUMMARY: failureSummary,
        GITHUB_EVENT_NAME: "pull_request",
        RUNNER_TEMP: failed.directory,
        PV_TEST_SCAN_EXIT: String(status),
        PV_TEST_SCAN_OUTPUT: output,
      }
    );
    assert.equal(failure.status, status);
    assert.doesNotMatch(failure.stdout, /::warning/);
    assert(
      !existsSync(failureSummary),
      "failed scans must not report advisory success"
    );
    assert(!existsSync(path.join(failed.directory, "unfixed-hasura.md")));
  }

  const unavailable = fixture(t);
  const unavailableSummary = path.join(unavailable.directory, "summary.md");
  const unavailableResult = unavailable.run(
    "scripts/scan-container.mjs",
    ["hasura", "--unfixed"],
    {
      GITHUB_STEP_SUMMARY: unavailableSummary,
      GITHUB_EVENT_NAME: "pull_request",
      RUNNER_TEMP: path.join(unavailable.directory, "missing-directory"),
      PV_TEST_SCAN_OUTPUT: nativeReport,
    }
  );
  assert.equal(unavailableResult.status, 0, unavailableResult.stderr);
  assert.match(unavailableResult.stderr, /Unfixed advisory report unavailable/);
  assert.match(
    unavailableResult.stdout,
    /::warning title=Unfixed image vulnerabilities/
  );
  assert.match(readFileSync(unavailableSummary, "utf8"), /CVE-2000-0001/);

  const scheduled = fixture(t);
  const scheduledResult = scheduled.run(
    "scripts/scan-container.mjs",
    ["hasura", "--unfixed"],
    {
      GITHUB_STEP_SUMMARY: path.join(scheduled.directory, "summary.md"),
      GITHUB_EVENT_NAME: "schedule",
      RUNNER_TEMP: scheduled.directory,
      PV_TEST_SCAN_OUTPUT: nativeReport,
    }
  );
  assert.equal(scheduledResult.status, 0, scheduledResult.stderr);
  assert.match(scheduledResult.stdout, /::warning/);
  assert(!existsSync(path.join(scheduled.directory, "unfixed-hasura.md")));
});

test("advisory wrapper downloads same-run reports and comments only on the current same-repository PR", async (t) => {
  const workflow = parse(
    readFileSync(".github/workflows/unfixed-image-advisories.yml", "utf8")
  );
  const job = workflow.jobs.comment;
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs.images.permissions, { contents: "read" });
  assert.equal(
    workflow.jobs.images.uses,
    "./.github/workflows/security-scan.yml"
  );
  assert.equal(job.needs, "images");
  assert.equal(
    job.if,
    "${{ !cancelled() && github.event.pull_request.head.repo.full_name == github.repository }}"
  );
  assert.equal(job["continue-on-error"], true);
  assert.deepEqual(job.permissions, { "pull-requests": "write" });
  assert.equal(job.steps.length, 3);
  const [download, verify, comment] = job.steps;
  assert.match(download.uses, /^actions\/download-artifact@[a-f0-9]{40}$/);
  assert.equal(download.id, "download");
  assert.equal(download["continue-on-error"], true);
  assert.equal(verify.env.DOWNLOAD_RESULT, "${{ steps.download.outcome }}");
  assert.equal(
    verify.env.EXPECTED_REPORTS,
    "${{ needs.images.outputs.expected-reports }}"
  );
  assert.deepEqual(download.with, {
    pattern: "unfixed-image-*",
    path: "${{ runner.temp }}/unfixed-reports",
    "merge-multiple": true,
  });
  assert.match(
    comment.uses,
    /^marocchino\/sticky-pull-request-comment@[a-f0-9]{40}$/
  );
  assert.equal(comment.if, "steps.report.outputs.current == 'true'");
  assert.equal(comment.with.header, "unfixed-image-advisories");
  assert.equal(
    comment.with.only_update,
    "${{ steps.report.outputs.only_update }}"
  );
  assert.equal(comment.with.path, "${{ steps.report.outputs.report_path }}");
  assert.equal(comment.with.follow_symbolic_links, false);
  assert.match(comment.with.message, /github.event.pull_request.head.sha/);
  assert.match(
    comment.with.message,
    /Scanned merge commit: `\$\{\{ github.sha \}\}`/
  );
  assert.match(comment.with.message, /steps.report.outputs.incomplete/);
  assert.match(comment.with.message, /\{\{\{content\}\}\}/);

  const repository = "fixture/protocol-visualizer";
  const pr = {
    number: 12,
    state: "open",
    head: { sha: "fixture-head", repo: { full_name: repository } },
  };
  const require = createRequire(import.meta.url);
  async function verifyStatus({
    report = "Trivy reported unfixed vulnerabilities.",
    current = pr,
    imageResult = "success",
    downloadResult = "success",
    expectedReports = "1",
  } = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "pv-advisory-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    if (report !== null)
      writeFileSync(path.join(directory, "unfixed-indexer.md"), report);
    writeFileSync(
      path.join(directory, "unrelated.md"),
      "Trivy reported unfixed vulnerabilities."
    );
    const outputs = {};
    await vm.runInNewContext(`(async () => {${verify.with.script}\n})()`, {
      require,
      context: {
        repo: { owner: "fixture", repo: "protocol-visualizer" },
        payload: { pull_request: pr },
      },
      github: {
        rest: {
          pulls: {
            get: async (args) => {
              assert.equal(args.pull_number, 12);
              return { data: current };
            },
          },
        },
      },
      process: {
        env: {
          REPORT_DIRECTORY: directory,
          IMAGE_RESULT: imageResult,
          DOWNLOAD_RESULT: downloadResult,
          EXPECTED_REPORTS: expectedReports,
        },
      },
      core: {
        setOutput: (name, value) => {
          outputs[name] = value;
        },
      },
    });
    if (outputs.report_path)
      outputs.report_path = path.relative(directory, outputs.report_path);
    return outputs;
  }
  assert.deepEqual(await verifyStatus(), {
    current: "true",
    only_update: false,
    report_path: "unfixed-*.md",
    incomplete: "",
  });
  assert.deepEqual(
    await verifyStatus({ report: "No unfixed vulnerabilities." }),
    {
      current: "true",
      only_update: true,
      report_path: "unfixed-*.md",
      incomplete: "",
    }
  );
  assert.deepEqual(
    await verifyStatus({
      current: { ...pr, head: { ...pr.head, sha: "newer" } },
    }),
    {}
  );
  assert.deepEqual(
    await verifyStatus({ current: { ...pr, state: "closed" } }),
    {}
  );
  assert.deepEqual(
    await verifyStatus({
      current: {
        ...pr,
        head: { ...pr.head, repo: { full_name: "fork/repo" } },
      },
    }),
    {}
  );
  const partial = await verifyStatus({ imageResult: "failure" });
  assert.equal(partial.only_update, false);
  assert.match(partial.incomplete, /advisory reports are unavailable/);
  const missing = await verifyStatus({ report: null });
  assert.equal(missing.only_update, true);
  assert.match(missing.incomplete, /advisory reports are unavailable/);
  const short = await verifyStatus({ expectedReports: "8" });
  assert.equal(short.only_update, false);
  assert.match(short.incomplete, /advisory reports are unavailable/);
  const unavailable = await verifyStatus({ downloadResult: "failure" });
  assert.equal(unavailable.only_update, true);
  assert.equal(unavailable.report_path, "../no-unfixed-reports/*.md");
  assert.match(unavailable.incomplete, /advisory reports are unavailable/);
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

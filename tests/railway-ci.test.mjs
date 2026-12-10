import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { parse } from "yaml";

const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
const required = [255339919, "audit.yml"];

function releaseModule(sandbox) {
  const module = { exports: {} };
  vm.runInNewContext(readFileSync("scripts/railway-release.cjs", "utf8"), {
    ...sandbox,
    module,
  });
  return module.exports;
}

async function runWorkflowGate(script, sandbox) {
  const release = releaseModule({
    ...sandbox,
    require(name) {
      assert.fail(`Read-only gates must not load ${name}`);
    },
  });
  return vm.runInNewContext(`(async () => {${script}\n})()`, {
    ...sandbox,
    require(name) {
      assert.equal(name, "./scripts/railway-release.cjs");
      return release;
    },
  });
}

async function runGate(
  response,
  checks = [{ status: "completed", conclusion: "success" }],
  statuses = [],
  branchHead = "merged-release",
  workflowRuns = []
) {
  const match = workflow.match(
    / {6}- name: Wait for external checks\n[\s\S]*? {10}script: \|\n([\s\S]*?)(?=^ {6}- name:)/m
  );
  assert(match, "production apply must wait for merge CI");
  const calls = [];
  const attempts = new Map();
  let statusReads = 0;
  const script = match[1].replace(/^ {12}/gm, "");
  const sandbox = {
    process: { env: { MERGE_COMMIT_SHA: "merged-release" } },
    context: {
      repo: { owner: "fixture", repo: "fixture" },
      runId: 42,
      sha: "merged-release",
    },
    core: { info() {} },
    setTimeout(resolve) {
      resolve();
    },
    github: {
      async paginate(method, args) {
        if (method === "workflowRuns") {
          assert.equal(args.head_sha, "merged-release");
          assert.equal(args.per_page, 100);
          return workflowRuns;
        }
        assert.equal(args.ref, "merged-release");
        if (method === "statuses")
          return typeof statuses === "function"
            ? statuses(statusReads++)
            : statuses;
        return checks;
      },
      rest: {
        checks: { listForRef() {} },
        repos: {
          listCommitStatusesForRef: "statuses",
          async getBranch(args) {
            assert.equal(args.branch, "master");
            return {
              data: {
                commit: {
                  sha:
                    typeof branchHead === "function"
                      ? branchHead()
                      : branchHead,
                },
              },
            };
          },
        },
        actions: {
          listWorkflowRunsForRepo: "workflowRuns",
          async getWorkflowRun(args) {
            assert.equal(args.run_id, 42);
            return { data: { check_suite_id: 100 } };
          },
          async listWorkflowRuns(args) {
            calls.push({ ...args });
            const attempt = attempts.get(args.workflow_id) ?? 0;
            attempts.set(args.workflow_id, attempt + 1);
            return {
              data: { workflow_runs: response(args.workflow_id, attempt) },
            };
          },
        },
      },
    },
  };
  await runWorkflowGate(script, sandbox);
  return calls;
}

test("requiring release gates only declares functions without reading environment or loading providers", () => {
  const release = releaseModule({
    process: new Proxy(
      {},
      {
        get() {
          assert.fail("Module loading must not use process or tokens");
        },
      }
    ),
    require(name) {
      assert.fail(`Module loading must not read, spawn or import ${name}`);
    },
  });
  assert.equal(typeof release.waitForExternalChecks, "function");
  assert.equal(typeof release.verify, "function");
});

test("production release checks out the exact push revision before read-only gates and gates bootstrap and credentials", async () => {
  const apply = workflow.split("\n  railway-apply:")[1];
  assert.match(apply, /^ {6}checks: read$/m);
  assert.match(apply, /^ {6}statuses: read$/m);
  const needs = apply.match(/^\s+needs:\s*\[([\s\S]*?)\]/m)?.[1];
  assert(needs, "production apply must declare its deployment gates");
  assert.deepEqual(
    needs
      .split(",")
      .map((job) => job.trim())
      .filter(Boolean)
      .sort(),
    ["source", "security-audit"].sort()
  );
  assert.match(
    apply,
    /environment:\n {6}name: production\n {6}deployment: false/
  );
  assert(!workflow.includes("  railway-plan:"));
  assert(!workflow.includes("run-id:"));
  assert(!workflow.includes("actions/upload-artifact@"));
  assert(!workflow.includes("actions/download-artifact@"));
  assert(!workflow.includes("secrets.RAILWAY_TOKEN"));
  assert.equal(
    (workflow.match(/secrets.RAILWAY_DEPLOY_TOKEN/g) ?? []).length,
    4
  );
  assert.match(apply, /steps:\n {6}- name: Checkout merged configuration\n/);
  const checkout = apply
    .split("- name: Checkout merged configuration")[1]
    .split("\n      - name:")[0];
  assert(checkout.includes("persist-credentials: false"));
  assert.match(checkout, /ref: \$\{\{ github\.sha \}\}/);
  assert(
    apply.indexOf("- name: Checkout merged configuration") <
      apply.indexOf("- name: Select production infrastructure change")
  );
  assert(
    apply.indexOf("- name: Select production infrastructure change") <
      apply.indexOf("- name: Wait for external checks")
  );
  assert(
    apply.indexOf("- name: Wait for external checks") <
      apply.indexOf("- name: Bootstrap")
  );
  assert(
    apply.indexOf("- name: Wait for external checks") <
      apply.indexOf("secrets.RAILWAY_DEPLOY_TOKEN")
  );
  assert(!apply.includes('install-dependencies: "false"'));
  const steps = parse(workflow).jobs["railway-apply"].steps;
  assert.equal(parse(workflow).jobs["railway-apply"].env, undefined);
  assert.equal(
    parse(workflow).jobs["railway-apply"].if,
    "github.event_name == 'push' && github.ref == 'refs/heads/master'"
  );
  const eligibility = steps.find(
    (step) => step.name === "Select production infrastructure change"
  );
  assert(eligibility.id, "release selection must declare its output ID");
  const dependentSteps = [
    "Wait for external checks",
    "Bootstrap",
    "Verify cache password before infrastructure apply",
    "Apply and replan base infrastructure",
    "Deploy and verify merged cache",
    "Apply and replan applications",
  ];
  for (const name of dependentSteps.slice(2)) {
    const { env } = steps.find((step) => step.name === name);
    assert.equal(env.RAILWAY_PROJECT_ID, "${{ vars.RAILWAY_PROJECT_ID }}");
    assert.equal(
      env.RAILWAY_ENVIRONMENT_ID,
      "${{ vars.RAILWAY_ENVIRONMENT_ID }}"
    );
    if (name.startsWith("Apply and replan"))
      assert.equal(
        env.RAILWAY_PRODUCTION_ENVIRONMENT_ID,
        "${{ vars.RAILWAY_ENVIRONMENT_ID }}"
      );
  }
  assert.deepEqual(
    steps.map((step) => step.name),
    [
      "Checkout merged configuration",
      "Select production infrastructure change",
      ...dependentSteps,
    ]
  );
  assert.equal(
    parse(workflow).jobs["railway-apply"]["continue-on-error"] ?? false,
    false
  );
  assert.equal(
    parse(workflow).concurrency["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}"
  );
  assert.deepEqual(parse(workflow).jobs["railway-apply"].concurrency, {
    group: "railway-infrastructure-production",
    "cancel-in-progress": false,
    queue: "max",
  });
  assert.equal(
    steps.find((step) => step.name === "Wait for external checks").env
      .MERGE_COMMIT_SHA,
    `\${{ github.sha }}`
  );
  const cacheStep = steps.find(
    (step) => step.name === "Deploy and verify merged cache"
  );
  assert(
    cacheStep.id,
    "the verified cache step must publish its deployment ID"
  );
  assert.equal(
    steps.find((step) => step.name === "Apply and replan applications").env
      .RAILWAY_CACHE_DEPLOYMENT_ID,
    `\${{ steps.${cacheStep.id}.outputs.deployment-id }}`
  );
  for (const step of steps)
    assert.equal(step["continue-on-error"] ?? false, false);
  for (const [name, method, args] of [
    [
      "Wait for external checks",
      "waitForExternalChecks",
      "{ github, context, core }",
    ],
    [
      "Apply and replan base infrastructure",
      "deployBase",
      "{ github, context, core }",
    ],
    [
      "Deploy and verify merged cache",
      "deployCache",
      "{ github, context, core }",
    ],
    [
      "Apply and replan applications",
      "deployApplications",
      "{ github, context, core }",
    ],
  ])
    assert.equal(
      steps.find((step) => step.name === name).with.script.trim(),
      `await require("./scripts/railway-release.cjs").${method}(${args});`
    );
  for (const name of dependentSteps)
    assert.equal(
      steps.find((step) => step.name === name).if,
      `steps.${eligibility.id}.outputs.relevant == 'true'`,
      name
    );
  assert.match(apply, /group: railway-infrastructure-production/);
  assert(
    workflow.indexOf("- name: Wait for external checks") <
      workflow.indexOf("- name: Apply and replan applications")
  );
  const calls = await runGate((name, attempt) =>
    attempt === 0 ? [] : [{ status: "completed", conclusion: "success" }]
  );
  assert.deepEqual(
    [...new Set(calls.map((call) => call.workflow_id))].sort(),
    required.toSorted()
  );
  for (const call of calls) {
    assert.equal(call.head_sha, "merged-release");
    assert.equal(
      call.event,
      call.workflow_id === "audit.yml" ? "push" : "dynamic"
    );
  }
  assert.equal(
    calls.filter((call) => call.workflow_id === 255339919).length,
    2
  );
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(ci, /^ {2}push:\n {4}branches: \[master\]$/m);
  for (const [job, path] of [["security-audit", "security-scan.yml"]]) {
    const declaration = parse(ci).jobs[job];
    assert.equal(declaration.name, "Release images and integration");
    assert.equal(declaration.if, "github.event_name != 'pull_request'");
    assert.equal(declaration.uses, `./.github/workflows/${path}`);
    const reusable = readFileSync(`.github/workflows/${path}`, "utf8");
    assert.match(reusable, /^ {2}workflow_call:$/m);
    assert(!/^ {2}pull_request:/m.test(reusable));
    const advisory = parse(
      readFileSync(".github/workflows/unfixed-image-advisories.yml", "utf8")
    );
    assert.deepEqual(advisory.on.pull_request.types, [
      "opened",
      "synchronize",
      "reopened",
    ]);
    assert.equal(advisory.jobs.images.uses, declaration.uses);
    assert.deepEqual(advisory.jobs.images.permissions, { contents: "read" });
    assert(!/^ {2}push:/m.test(reusable));
    assert(!reusable.includes("group: ${{ github.workflow }}"));
  }
  const audit = readFileSync(".github/workflows/audit.yml", "utf8");
  assert.equal(parse(audit).jobs.audit.name, "Dependency audit");
  assert.match(audit, /^ {2}push:\n {4}branches: \[master\]$/m);
  assert(!audit.includes("workflow_call:"));
  assert(!ci.includes("uses: ./.github/workflows/audit.yml"));
});

const mergedPR = {
  number: 7,
  merged_at: "2026-11-13",
  merge_commit_sha: "merged-release",
  base: { ref: "master", repo: { full_name: "fixture/fixture" } },
  head: { sha: "reviewed-head", repo: { full_name: "fixture/fixture" } },
};

async function selectRelease({
  prs,
  eventName = "push",
  ref = "refs/heads/master",
  push = {},
} = {}) {
  const match = workflow.match(
    / {6}- name: Select production infrastructure change\n[\s\S]*? {10}script: \|\n([\s\S]*?)(?=^ {6}- name:)/m
  );
  assert(match, "CI must select trusted merged changes");
  const outputs = {};
  const calls = [];
  const sandbox = {
    require(name) {
      assert.fail(
        `Release eligibility must not load ${name} from the checkout`
      );
    },
    context: {
      repo: { owner: "fixture", repo: "fixture" },
      sha: "merged-release",
      payload: { repository: { full_name: "fixture/fixture" }, ...push },
      eventName,
      ref,
    },
    core: {
      info() {},
      setOutput(name, value) {
        outputs[name] = value;
      },
    },
    github: {
      async paginate(method, args) {
        assert.equal(method, "associated");
        assert.equal(args.commit_sha, "merged-release");
        return prs ?? [mergedPR];
      },
      rest: {
        repos: { listPullRequestsAssociatedWithCommit: "associated" },
        actions: {
          async listWorkflowRuns(args) {
            calls.push(args);
            throw new Error("PR plan lookup must not run");
          },
        },
      },
    },
  };
  const script = match[1].replace(/^ {12}/gm, "");
  await vm.runInNewContext(`(async () => {${script}\n})()`, sandbox);
  return { outputs, calls };
}

test("CI reconciles reviewed master merges including docs-only and fork PRs without PR plans", async () => {
  const { outputs, calls } = await selectRelease();
  assert.equal(outputs.relevant, "true");
  assert.deepEqual(calls, []);
  assert.equal(
    (
      await selectRelease({
        prs: [{ ...mergedPR, title: "docs: correct self-hosting guide" }],
      })
    ).outputs.relevant,
    "true"
  );
  await runGate(() => [{ status: "completed", conclusion: "success" }]);
  assert.equal(
    (
      await selectRelease({
        prs: [{ ...mergedPR, head: { repo: { full_name: "fork/fixture" } } }],
      })
    ).outputs.relevant,
    "true"
  );
  assert.equal(
    (await selectRelease({ prs: [{ ...mergedPR, head: { repo: null } }] }))
      .outputs.relevant,
    "true"
  );
});

test("CI blocks deployment for direct pushes and untrusted merge targets", async () => {
  await assert.rejects(
    selectRelease({ prs: [] }),
    /reviewed PR merged into master/
  );
  for (const input of [
    { push: { forced: true } },
    { push: { created: true } },
    { push: { deleted: true } },
    { eventName: "pull_request" },
    { eventName: "workflow_dispatch" },
    { ref: "refs/heads/MASTER" },
    { ref: "refs/heads/develop" },
  ])
    await assert.rejects(selectRelease(input), /exact master push/);
  for (const merge_commit_sha of ["another-merge", null]) {
    await assert.rejects(
      selectRelease({ prs: [{ ...mergedPR, merge_commit_sha }] }),
      /reviewed PR merged into master/
    );
  }
  for (const pr of [
    { ...mergedPR, merged_at: null },
    { ...mergedPR, base: { ...mergedPR.base, ref: "another-branch" } },
    {
      ...mergedPR,
      base: { ref: "master", repo: { full_name: "another/fixture" } },
    },
    { ...mergedPR, base: { ref: "master", repo: null } },
  ]) {
    await assert.rejects(
      selectRelease({ prs: [pr] }),
      /reviewed PR merged into master/
    );
  }
});

test("production apply blocks failed managed CodeQL and additional commit checks", async () => {
  await assert.rejects(
    runGate((name) => [
      {
        status: "completed",
        conclusion: name === 255339919 ? "failure" : "success",
      },
    ]),
    /255339919: failure/
  );
  for (const status of ["completed", "in_progress"]) {
    await assert.rejects(
      runGate(
        () => [{ status: "completed", conclusion: "success" }],
        [
          {
            name: "Socket Security",
            status,
            conclusion: status === "completed" ? "failure" : null,
          },
        ]
      ),
      status === "completed" ? /Socket Security/ : /Timed out/
    );
  }
});

test("production apply rejects failed or skipped merge CI", async () => {
  for (const workflow of required)
    for (const conclusion of ["failure", "cancelled", "skipped"]) {
      await assert.rejects(
        runGate((name) => [
          {
            status: "completed",
            conclusion: name === workflow ? conclusion : "success",
          },
        ]),
        new RegExp(conclusion)
      );
    }
});

test("production apply times out when merge CI never finishes", async () => {
  await assert.rejects(
    runGate(() => [{ status: "in_progress", conclusion: null }]),
    /Timed out/
  );
  await assert.rejects(
    runGate(() => []),
    /Timed out/
  );
  await assert.rejects(
    runGate((name) =>
      name === "audit.yml"
        ? []
        : [{ status: "completed", conclusion: "success" }]
    ),
    /Timed out/
  );
  await assert.rejects(
    runGate(() => [{ status: "completed", conclusion: "success" }], []),
    /Timed out/
  );
});

test("optional neutral or skipped checks do not block successful required workflows", async () => {
  await runGate(
    () => [{ status: "completed", conclusion: "success" }],
    [
      { status: "completed", conclusion: "neutral" },
      { status: "completed", conclusion: "skipped" },
    ]
  );
});

test("production apply excludes its own check suite without ignoring other apply jobs", async () => {
  const ownCheck = {
    name: "apply",
    status: "in_progress",
    conclusion: null,
    check_suite: { id: 100 },
  };
  const success = { status: "completed", conclusion: "success" };
  await runGate(() => [success], [ownCheck, success]);
  await assert.rejects(
    runGate(
      () => [success],
      [ownCheck, { ...ownCheck, check_suite: { id: 101 } }, success]
    ),
    /Timed out/
  );
});

test("production apply excludes only same-SHA scheduled/manual drift suites", async () => {
  const passed = () => [{ status: "completed", conclusion: "success" }];
  const run = {
    head_sha: "merged-release",
    path: ".github/workflows/railway-drift.yml",
    event: "schedule",
    check_suite_id: 101,
  };
  const success = {
    name: "Other check",
    status: "completed",
    conclusion: "success",
  };
  for (const [event, status, conclusion] of [
    ["schedule", "in_progress", null],
    ["workflow_dispatch", "completed", "failure"],
  ]) {
    for (const suffix of [
      "",
      "@master",
      "@refs/heads/master",
      "@merged-release",
    ]) {
      await runGate(
        passed,
        [
          success,
          { name: "Drift", status, conclusion, check_suite: { id: 101 } },
        ],
        [],
        "merged-release",
        [{ ...run, event, path: `${run.path}${suffix}` }]
      );
    }
  }
  for (const candidate of [
    { ...run, head_sha: "older-release" },
    { ...run, path: ".github/workflows/other.yml" },
    { ...run, path: ".github/workflows/other-railway-drift.yml@master" },
    { ...run, path: `${run.path}.bak@master` },
    { ...run, path: `${run.path}@` },
    { ...run, path: null },
    { ...run, path: `${run.path}@master`, head_sha: "older-release" },
    { ...run, path: `${run.path}@master`, event: "push" },
    { ...run, event: "push" },
    { ...run, check_suite_id: 102 },
    { ...run, check_suite_id: null },
  ]) {
    await assert.rejects(
      runGate(
        passed,
        [
          success,
          {
            name: "Railway config drift",
            status: "completed",
            conclusion: "failure",
            check_suite: { id: 101 },
          },
        ],
        [],
        "merged-release",
        [candidate]
      ),
      /Railway config drift: failure/
    );
  }
});

test("scheduled drift defers missing or pending production CI instead of blocking reconciliation", async () => {
  const drift = parse(
    readFileSync(".github/workflows/railway-drift.yml", "utf8")
  );
  assert.equal(drift.permissions.actions, "read");
  assert.equal(drift.permissions["pull-requests"], "read");
  assert.deepEqual(drift.jobs.plan.environment, {
    name: "production",
    deployment: false,
  });
  assert.deepEqual(
    drift.jobs.plan.concurrency,
    parse(workflow).jobs["railway-apply"].concurrency
  );
  assert.equal(drift.jobs.plan["timeout-minutes"], 15);
  assert.deepEqual(drift.on.schedule, [{ cron: "0 0 * * *" }]);
  assert.deepEqual(Object.keys(drift.on).sort(), [
    "schedule",
    "workflow_dispatch",
  ]);
  const preflight = drift.jobs.preflight;
  assert.equal(preflight["continue-on-error"], true);
  assert.equal(drift.jobs.plan["continue-on-error"], true);
  assert.equal(
    preflight.concurrency,
    undefined,
    "preflight must not queue behind production apply"
  );
  assert.equal(preflight.environment, undefined);
  assert.equal(preflight.env, undefined);
  assert(!JSON.stringify(preflight).includes("secrets."));
  assert.equal(preflight.outputs.check, `\${{ steps.release.outputs.check }}`);
  assert.equal(drift.jobs.plan.needs, "preflight");
  assert.equal(drift.jobs.plan.if, "needs.preflight.outputs.check == 'true'");
  const gate = preflight.steps.find((step) => step.id === "release");
  assert(
    gate,
    "drift must check release status outside the shared concurrency group"
  );
  assert.equal(
    preflight.steps[0].run,
    'test "$GITHUB_REF" = refs/heads/master'
  );
  const steps = drift.jobs.plan.steps;
  assert.equal(steps[0].with.ref, `\${{ github.sha }}`);
  assert(!steps.some((step) => step.name === "Require exact master ref"));
  const plan = steps.at(-1);
  assert.equal(plan.if, "steps.current.outputs.check == 'true'");
  assert.deepEqual(plan.env, {
    RAILWAY_TOKEN: `\${{ secrets.RAILWAY_TOKEN }}`,
    RAILWAY_PROJECT_ID: `\${{ vars.RAILWAY_PROJECT_ID }}`,
    RAILWAY_ENVIRONMENT_ID: `\${{ vars.RAILWAY_ENVIRONMENT_ID }}`,
  });
  let descriptors;
  await vm.runInNewContext(
    `(async () => {${plan.with.script.replace(`\${{ steps.current.outputs.ciFailed == 'true' }}`, "true")}\n})()`,
    {
      github: {},
      context: {},
      core: {},
      require(name) {
        assert.equal(name, "./scripts/railway-drift.cjs");
        return {
          async checkDrift({ plans, ciFailed }) {
            assert.equal(ciFailed, true);
            descriptors = JSON.parse(JSON.stringify(plans));
          },
        };
      },
    }
  );
  assert.deepEqual(descriptors, [
    { file: ".railway/base.ts", partial: "base" },
    { file: ".railway/railway.ts", partial: "applications" },
  ]);
  for (const [
    workflow_runs,
    expected,
    branchHead = "current-master",
    trusted = true,
  ] of [
    [[], "false"],
    [[{ status: "queued" }], "false"],
    [[{ status: "in_progress" }], "false"],
    [[{ status: "completed", conclusion: "success" }], "true"],
    [[{ status: "completed", conclusion: "failure" }], "true"],
    [[{ status: "completed", conclusion: "success" }], "false", "newer-master"],
    [
      [{ status: "completed", conclusion: "failure" }],
      "unverifiable",
      "current-master",
      false,
    ],
  ]) {
    const outputs = {};
    const summary = [];
    const result = vm.runInNewContext(
      `(async () => {${gate.with.script}\n})()`,
      {
        context: {
          repo: { owner: "fixture", repo: "fixture" },
          sha: "current-master",
        },
        github: {
          async paginate(method, args) {
            assert.equal(method, "associated");
            assert.equal(args.commit_sha, "current-master");
            return trusted
              ? [{ ...mergedPR, merge_commit_sha: "current-master" }]
              : [];
          },
          rest: {
            repos: {
              listPullRequestsAssociatedWithCommit: "associated",
              async getBranch(args) {
                assert.equal(args.branch, "master");
                return { data: { commit: { sha: branchHead } } };
              },
            },
            actions: {
              async listWorkflowRuns(args) {
                assert.equal(args.workflow_id, "ci.yml");
                assert.equal(args.head_sha, "current-master");
                assert.equal(args.event, "push");
                assert.equal(args.per_page, 1);
                return { data: { workflow_runs } };
              },
            },
          },
        },
        core: {
          setOutput(name, value) {
            outputs[name] = value;
          },
          notice() {},
          summary: {
            addRaw(message) {
              summary.push(message);
              return this;
            },
            async write() {},
          },
        },
      }
    );
    if (expected === "unverifiable") {
      await assert.rejects(result, /reviewed PR/);
      assert.match(summary.join(""), /Unverifiable/);
      assert.notEqual(outputs.check, "true");
    } else {
      await result;
      assert.equal(outputs.check, expected);
      if (expected === "false") assert.match(summary.join(""), /deferred/);
    }
  }
  for (const [head, workflow_runs, expected] of [
    ["current-master", [{ status: "completed", conclusion: "success" }], true],
    ["current-master", [{ status: "completed", conclusion: "failure" }], true],
    ["current-master", [{ status: "in_progress" }], false],
    ["current-master", [{ status: "queued" }], false],
    ["current-master", [], false],
    ["newer-master", [{ status: "completed", conclusion: "success" }], false],
  ]) {
    const outputs = {};
    const current = steps.find((step) => step.id === "current");
    const messages = [];
    await vm.runInNewContext(`(async () => {${current.with.script}\n})()`, {
      context: { repo: {}, sha: "current-master" },
      github: {
        rest: {
          repos: {
            getBranch: async () => ({ data: { commit: { sha: head } } }),
          },
          actions: {
            async listWorkflowRuns(args) {
              assert.equal(args.workflow_id, "ci.yml");
              assert.equal(args.head_sha, "current-master");
              assert.equal(args.event, "push");
              return { data: { workflow_runs } };
            },
          },
        },
      },
      core: {
        setOutput(name, value) {
          outputs[name] = value;
        },
        notice() {},
        summary: {
          addRaw(message) {
            messages.push(message);
            return this;
          },
          async write() {},
        },
      },
    });
    assert.equal(outputs.check, String(expected));
    if (!expected) assert.match(messages.join(""), /deferred/);
    else
      assert.equal(
        outputs.ciFailed,
        String(workflow_runs[0].conclusion !== "success")
      );
  }
});

test("production apply blocks failed or pending external commit statuses", async () => {
  const codeql = () => [{ status: "completed", conclusion: "success" }];
  for (const state of ["failure", "error", "pending"]) {
    await assert.rejects(
      runGate(codeql, undefined, [
        { context: "security/snyk (Olympus DAO)", state },
      ]),
      state === "pending" ? /Timed out/ : /security\/snyk/
    );
  }
  const calls = await runGate(codeql, undefined, (attempt) => [
    {
      context: "security/snyk (Olympus DAO)",
      state: attempt === 0 ? "pending" : "success",
    },
  ]);
  assert.equal(calls.length, required.length * 2);
});

test("production apply uses the newest status per context and excludes downstream deployments", async () => {
  const codeql = () => [{ status: "completed", conclusion: "success" }];
  await runGate(codeql, undefined, [
    { context: "security/snyk (Olympus DAO)", state: "success" },
    { context: "security/snyk (Olympus DAO)", state: "failure" },
    { context: "protocol-visualizer - snapshot-publisher", state: "pending" },
    { context: "protocol-visualizer - snapshot-monitor", state: "failure" },
  ]);
  await assert.rejects(
    runGate(codeql, undefined, [
      { context: "security/snyk (Olympus DAO)", state: "pending" },
      { context: "security/snyk (Olympus DAO)", state: "success" },
    ]),
    /Timed out/
  );
});

async function verifyPlan({
  raw,
  branchHead = "merged-release",
  kind = "railway.config.plan",
  version = 1,
  claim,
  changeSet = { version: 1, changes: [] },
} = {}) {
  const sandbox = {
    process: {
      env: {
        RUNNER_TEMP: "/fixture-private",
        RAILWAY_ENVIRONMENT_ID: "production",
      },
    },
    context: {
      repo: { owner: "fixture", repo: "fixture" },
      sha: "merged-release",
    },
    require(name) {
      if (name === "node:fs")
        return {
          readFileSync(path) {
            assert.equal(path, "/fixture-private/railway-plan.json");
            if (raw !== undefined) return raw;
            return JSON.stringify({
              kind,
              version,
              claim,
              changeSet,
            });
          },
        };
      assert.fail(`Unexpected custom saved-plan verification: ${name}`);
    },
    github: {
      rest: {
        repos: {
          async getBranch(args) {
            assert.equal(args.branch, "master");
            return { data: { commit: { sha: branchHead } } };
          },
        },
      },
    },
  };
  await releaseModule(sandbox).verify(sandbox);
}

test("automatic apply blocks existing main DB image transitions but permits normal unrelated changes", async () => {
  await assert.rejects(
    verifyPlan({ raw: "fixture-private-plan-do-not-log" }),
    (error) => {
      assert.match(error.message, /Native Railway plan could not be read/);
      assert(!error.message.includes("fixture-private-plan-do-not-log"));
      return true;
    }
  );
  const sourceUpdate = {
    kind: "resource.update",
    address: "database.Postgres",
    field: "source",
    before: {
      type: "image",
      image: "ghcr.io/railwayapp-templates/postgres-ssl:16",
    },
    after: {
      type: "image",
      image: "ghcr.io/railwayapp-templates/postgres-ssl:18",
    },
    severity: "safe",
    deployEffect: "deploy",
  };
  const check = (changes) => verifyPlan({ changeSet: { version: 1, changes } });
  await assert.rejects(
    check([{ ...sourceUpdate, address: "database.rpc-cache-postgres" }]),
    /separately approved manual reset/
  );
  await assert.rejects(
    check([sourceUpdate]),
    /separately approved manual reset/
  );
  await assert.rejects(
    check([{ ...sourceUpdate, before: null }]),
    /manual reset/
  );
  await assert.rejects(check([{ ...sourceUpdate, after: {} }]), /manual reset/);
  await check([{ ...sourceUpdate, address: "service.frontend" }]);
  await check([{ ...sourceUpdate, field: "deploy", before: {}, after: {} }]);
  await check([{ ...sourceUpdate, before: sourceUpdate.after }]);
  await check([
    {
      kind: "resource.create",
      address: "database.Postgres",
      resource: { source: sourceUpdate.after },
    },
  ]);
  for (const changeSet of [
    null,
    {},
    { version: 2, changes: [] },
    { version: 1, changes: [null] },
  ])
    await assert.rejects(verifyPlan({ changeSet }), /saved plan/i);
  await assert.rejects(verifyPlan({ kind: "unknown" }), /saved plan/i);
  await assert.rejects(verifyPlan({ version: 2 }), /saved plan/i);
  await assert.rejects(verifyPlan({ claim: "true" }), /saved plan/i);
  await verifyPlan({ claim: true });
});

test("automatic apply requires production bucket instances to be provisioned separately", async () => {
  const bucket = { address: "bucket.monitor-state", severity: "safe" };
  await assert.rejects(
    verifyPlan({
      changeSet: {
        version: 1,
        changes: [{ ...bucket, kind: "resource.create" }],
      },
    }),
    /blocked for bucket\.monitor-state\. Provision its bucket instance/
  );
  await verifyPlan({
    changeSet: {
      version: 1,
      changes: [
        { ...bucket, kind: "resource.update" },
        { address: "service.indexer-monitor", kind: "resource.create" },
      ],
    },
  });
});

test("production apply rejects an older queued release after master advances", async () => {
  let branchReads = 0;
  await assert.rejects(
    runGate(
      () => [],
      undefined,
      [],
      () => (++branchReads === 1 ? "merged-release" : "newer-release")
    ),
    /advanced/
  );
  await assert.rejects(
    runGate(
      () => [{ status: "completed", conclusion: "success" }],
      undefined,
      [],
      "newer-release"
    ),
    /advanced/
  );
  await assert.rejects(verifyPlan({ branchHead: "newer-release" }), /advanced/);
  assert(
    workflow.indexOf("- name: Deploy and verify merged cache") <
      workflow.indexOf("- name: Apply and replan applications")
  );
});

async function checkNativeApplyResult(result, options = {}) {
  const {
    exitCode = 0,
    raw,
    savedPlan = JSON.stringify({ changeSet: { changes: [] } }),
    error,
    operation = "apply",
    branchHead = "merged-release",
    branchError = false,
    token = "fixture-only",
    project,
    environment,
  } = {
    project: "fixture-project-id",
    environment: "fixture-production-id",
    ...options,
  };
  let branchChecked = false;
  let privateUmask = false;
  const privateMarker = "fixture-private-output-do-not-log";
  const logs = [];
  try {
    const sandbox = {
      context: {
        repo: { owner: "fixture", repo: "fixture" },
        sha: "merged-release",
      },
      github: {
        rest: {
          repos: {
            async getBranch(args) {
              assert.deepEqual(
                { ...args },
                { owner: "fixture", repo: "fixture", branch: "master" }
              );
              if (branchError) throw new Error("fixture branch unavailable");
              branchChecked = true;
              return { data: { commit: { sha: branchHead } } };
            },
          },
        },
      },
      process: {
        env: {
          RAILWAY_API_TOKEN: token,
          RUNNER_TEMP: "/fixture-private",
          RAILWAY_PROJECT_ID: project,
          RAILWAY_ENVIRONMENT_ID: environment,
        },
        umask(mode) {
          assert.equal(mode, 0o077);
          privateUmask = true;
        },
      },
      core: {
        info(message) {
          logs.push(message);
        },
      },
      require(name) {
        if (name === "node:fs")
          return {
            readFileSync(path, encoding) {
              assert.equal(path, "/fixture-private/railway-plan.json");
              assert.equal(encoding, "utf8");
              return savedPlan;
            },
          };
        assert.equal(name, "node:child_process");
        return {
          spawnSync(command, args, options) {
            assert.equal(command, "railway");
            if (operation === "apply") {
              assert(
                branchChecked,
                "master must be checked before native apply"
              );
              assert.equal(branchHead, "merged-release");
            }
            if (operation === "plan") {
              assert(
                privateUmask,
                "plan files must be private before native write"
              );
              assert.equal(
                options.env._,
                "railway",
                "SDK evaluator must check the pinned Railway CLI version"
              );
            }
            assert.equal(
              JSON.stringify(args),
              JSON.stringify(
                operation === "apply"
                  ? [
                      "config",
                      "apply",
                      "--environment",
                      "fixture-production-id",
                      "--plan",
                      "/fixture-private/railway-plan.json",
                      "--yes",
                      "--json",
                    ]
                  : [
                      "config",
                      "plan",
                      "--environment",
                      "fixture-production-id",
                      "--out",
                      "/fixture-private/railway-plan.json",
                    ]
              )
            );
            assert.equal(
              JSON.stringify(options.stdio),
              '["ignore","pipe","pipe"]'
            );
            return {
              status: exitCode,
              error,
              stdout:
                raw ?? JSON.stringify({ ...result, outputs: privateMarker }),
              stderr: privateMarker,
            };
          },
        };
      },
    };
    await releaseModule(sandbox)[operation]({
      ...sandbox,
      ...(operation === "apply" && { base: true }),
    });
    assert.equal(logs.length, 1);
  } catch (failure) {
    assert(!failure.message.includes(privateMarker));
    throw failure;
  } finally {
    assert(logs.every((message) => !message.includes(privateMarker)));
  }
}

test("native apply rechecks master before sending the saved plan", async () => {
  const result = { status: "applied", changes: [] };
  await checkNativeApplyResult(result);
  await assert.rejects(
    checkNativeApplyResult(result, { branchHead: "newer-release" }),
    /advanced/
  );
  await assert.rejects(
    checkNativeApplyResult(result, { branchError: true }),
    /branch unavailable/
  );
});

test("native CI apply requires applied/noop result and every change, never exit zero or raw output", async () => {
  await checkNativeApplyResult({
    status: "applied",
    changes: [{ status: "applied" }, { status: "noop" }],
  });
  await checkNativeApplyResult({ status: "noop", changes: [] });
  const plannedChanges = JSON.stringify({
    changeSet: {
      changes: [
        {
          kind: "resource.update",
          address: "service.fixture",
          field: "deploy",
        },
        {
          kind: "resource.update",
          address: "service.fixture",
          field: "source",
        },
      ],
    },
  });
  // Railway may combine multiple planned field changes in one receipt.
  await checkNativeApplyResult(
    { status: "applied", changes: [{ status: "applied" }] },
    { savedPlan: plannedChanges }
  );
  await assert.rejects(
    checkNativeApplyResult(
      { status: "applied", changes: [] },
      { savedPlan: plannedChanges }
    ),
    /did not report applied\/noop/
  );
  await assert.rejects(
    checkNativeApplyResult({
      status: "applied",
      changes: [{ status: "applied" }],
      diagnostics: [{ severity: "error" }],
    }),
    /did not report applied\/noop/
  );
  await assert.rejects(
    checkNativeApplyResult({
      status: "noop",
      changes: [{ status: "applied" }],
    }),
    /no-op requires an empty/
  );
  await assert.rejects(
    checkNativeApplyResult(
      { status: "noop", changes: [] },
      {
        savedPlan: JSON.stringify({
          changeSet: {
            changes: [{ kind: "update", address: "service.fixture" }],
          },
        }),
      }
    ),
    /no-op requires an empty/
  );
  await assert.rejects(
    checkNativeApplyResult(
      { status: "noop", changes: [] },
      { savedPlan: "fixture-private-output-do-not-log invalid JSON" }
    ),
    /plan could not be read/
  );
  for (const status of [
    "failed",
    "partially_applied",
    "applying",
    "staged",
    "unknown",
    null,
  ]) {
    await assert.rejects(
      checkNativeApplyResult({ status, changes: [] }),
      /did not report applied\/noop/
    );
    await assert.rejects(
      checkNativeApplyResult({ status: "applied", changes: [{ status }] }),
      /did not report applied\/noop/
    );
  }
  for (const result of [
    {},
    { status: "applied" },
    { status: "applied", changes: {} },
    { status: "applied", changes: [null] },
  ])
    await assert.rejects(
      checkNativeApplyResult(result),
      /did not report applied\/noop/
    );
  await assert.rejects(
    checkNativeApplyResult(
      {},
      { raw: "not JSON fixture-private-output-do-not-log" }
    ),
    /malformed JSON/
  );
  await assert.rejects(
    checkNativeApplyResult({ status: "applied", changes: [] }, { exitCode: 7 }),
    /Native Railway apply failed/
  );
  await assert.rejects(
    checkNativeApplyResult({}, { error: { code: "ENOENT" } }),
    /Native Railway apply failed/
  );
  const runbook = readFileSync("docs/railway-self-hosting.md", "utf8");
  for (const text of [
    "`applied`",
    "`noop`",
    "`partially_applied`",
    "read-only plan",
    "HTTP/TCP",
  ])
    assert(runbook.includes(text));
});

test("native CI planning is private, fails on missing token and retains native errors", async () => {
  for (const field of ["project", "environment"])
    for (const value of ["", undefined])
      await assert.rejects(
        checkNativeApplyResult({}, { operation: "plan", [field]: value }),
        /RAILWAY_PROJECT_ID|RAILWAY_ENVIRONMENT_ID/
      );
  await checkNativeApplyResult({}, { operation: "plan" });
  await assert.rejects(
    checkNativeApplyResult({}, { operation: "plan", exitCode: 7 }),
    /Native Railway plan failed/
  );
  await assert.rejects(
    checkNativeApplyResult(
      {},
      { operation: "plan", error: { code: "ENOENT" } }
    ),
    /Native Railway plan failed/
  );
  await assert.rejects(
    checkNativeApplyResult({}, { operation: "plan", token: "" }),
    /RAILWAY_DEPLOY_TOKEN/
  );
  await assert.rejects(
    checkNativeApplyResult({}, { token: "" }),
    /RAILWAY_DEPLOY_TOKEN/
  );
});
function cacheSnapshot(
  project,
  env,
  deploymentId,
  healthcheckPath = "/release-health",
  activeDeployments = [{ id: deploymentId, status: "SUCCESS" }]
) {
  return {
    environment: {
      id: env,
      projectId: project,
      serviceInstances: {
        pageInfo: { hasNextPage: false },
        edges: [
          {
            node: {
              serviceName: "rpc-cache",
              serviceId: "fixture-cache",
              healthcheckPath,
              activeDeployments,
            },
          },
        ],
      },
    },
  };
}

test("the release admits only the healthy deployment from the exact cache source upload", async () => {
  async function deploy({
    status = "SUCCESS",
    healthcheckPath,
    environmentId = "fixture-env",
    unavailable = false,
    activeUnavailable = false,
    lateSuccess = false,
    neverActive = false,
    overlapOnce = false,
    alwaysOverlap = false,
  } = {}) {
    const calls = [];
    let polled = false;
    let inactiveSnapshotReturned = false;
    let activeSnapshotReturned = false;
    let overlapReturned = false;
    let now = 0;
    const sandbox = {
      context: { repo: {}, sha: "exact-merge" },
      Date: { now: () => now },
      github: {
        rest: {
          repos: {
            getBranch: async () => ({
              data: { commit: { sha: "exact-merge" } },
            }),
          },
        },
      },
      process: {
        env: {
          RUNNER_TEMP: "/test",
          RAILWAY_PROJECT_ID: "fixture-project",
          RAILWAY_ENVIRONMENT_ID: "fixture-env",
        },
        umask() {},
      },
      setTimeout(resolve, delay) {
        now += delay;
        resolve();
      },
      core: {
        info() {},
        setOutput(key, value) {
          assert(
            activeSnapshotReturned,
            "deployment must be active before publishing its ID"
          );
          calls.push([key, value]);
        },
      },
      require(name) {
        if (name === "node:fs")
          return {
            mkdirSync() {},
            mkdtempSync: () => "/test/cache",
            rmSync() {},
          };
        assert.equal(name, "node:child_process");
        return {
          spawnSync(command, args) {
            if (command === "git") {
              assert.deepEqual(
                [...args],
                [
                  "archive",
                  "--format=tar",
                  "--output=/test/cache/source.tar",
                  "exact-merge",
                ]
              );
              return { status: 0 };
            }
            if (command === "tar") return { status: 0 };
            assert.equal(command, "railway");
            if (args[0] === "up") {
              assert.deepEqual(
                [...args],
                [
                  "up",
                  "/test/cache/source",
                  "--path-as-root",
                  "--detach",
                  "--json",
                  "--project",
                  "fixture-project",
                  "--environment",
                  "fixture-env",
                  "--service",
                  "fixture-cache",
                ]
              );
              return {
                status: 0,
                stdout: JSON.stringify({ deploymentId: "uploaded-cache" }),
              };
            }
            assert.equal(args[0], "api");
            const deploymentQuery = args[1].includes("deployment(id:");
            if (deploymentQuery)
              assert.deepEqual(
                JSON.parse(args[args.indexOf("--variables") + 1]),
                { id: "uploaded-cache" }
              );
            if (unavailable && deploymentQuery) {
              unavailable = false;
              return { status: 1 };
            }
            if (activeUnavailable && polled && !deploymentQuery) {
              activeUnavailable = false;
              return { status: 1 };
            }
            const deploymentActive =
              polled && inactiveSnapshotReturned && !neverActive;
            const overlap =
              deploymentActive &&
              (alwaysOverlap || (overlapOnce && !overlapReturned));
            const data = deploymentQuery
              ? {
                  deployment: {
                    id: "uploaded-cache",
                    status,
                    environmentId,
                    serviceId: "fixture-cache",
                  },
                }
              : cacheSnapshot(
                  "fixture-project",
                  "fixture-env",
                  deploymentActive ? "uploaded-cache" : "old-cache",
                  healthcheckPath,
                  overlap
                    ? [
                        { id: "old-cache", status: "SUCCESS" },
                        { id: "uploaded-cache", status: "SUCCESS" },
                      ]
                    : undefined
                );
            if (data.deployment) polled = true;
            else if (overlap) overlapReturned = true;
            else if (deploymentActive) {
              activeSnapshotReturned = true;
              if (lateSuccess) now += 15 * 60_000;
            } else if (polled) inactiveSnapshotReturned = true;
            return { status: 0, stdout: JSON.stringify({ data }) };
          },
        };
      },
    };
    await releaseModule(sandbox).deployCache(sandbox);
    return calls;
  }
  assert.deepEqual(await deploy(), [["deployment-id", "uploaded-cache"]]);
  assert.deepEqual(await deploy({ unavailable: true }), [
    ["deployment-id", "uploaded-cache"],
  ]);
  assert.deepEqual(await deploy({ activeUnavailable: true }), [
    ["deployment-id", "uploaded-cache"],
  ]);
  assert.deepEqual(await deploy({ overlapOnce: true }), [
    ["deployment-id", "uploaded-cache"],
  ]);
  await assert.rejects(
    deploy({ healthcheckPath: "/healthcheck" }),
    /did not configure/
  );
  await assert.rejects(
    deploy({ status: "FAILED" }),
    /application changes were withheld/
  );
  await assert.rejects(
    deploy({ environmentId: "wrong-env" }),
    /deployment identity/
  );
  await assert.rejects(
    deploy({ lateSuccess: true }),
    /Timed out waiting for the merged cache deployment/
  );
  await assert.rejects(
    deploy({ neverActive: true }),
    /Timed out waiting for the merged cache deployment/
  );
  await assert.rejects(
    deploy({ alwaysOverlap: true }),
    /Timed out waiting for the merged cache deployment/
  );
});

async function stagedApply(stage, options = {}) {
  const {
    owner = stage,
    missingBucket = false,
    checkSuites = true,
    activeCache = "verified-cache",
    nonconvergent = false,
    claimRequiredAfterApply = false,
    stagedChanges = null,
    disableWaitDuringPlan = false,
    replaceAfterCache = false,
    activeOverlap = false,
    replaceDuringApply = false,
    replaceDuringReplan = false,
    advanceMasterDuringCacheLookup,
  } = options;
  const calls = [];
  const change = {
    kind: "resource.update",
    address: stage === "base" ? "service.rpc-cache" : "service.indexer",
    field: "deploy",
  };
  let changes = [change];
  let cacheReplaced = false;
  let cacheLookups = 0;
  let branchAdvanced = false;
  const sandbox = {
    context: { repo: {}, sha: "exact-merge" },
    github: {
      rest: {
        repos: {
          getBranch: async () => {
            calls.push("master");
            if (replaceAfterCache && calls.includes("cache"))
              cacheReplaced = true;
            return {
              data: {
                commit: { sha: branchAdvanced ? "newer-merge" : "exact-merge" },
              },
            };
          },
        },
      },
    },
    process: {
      env: {
        RUNNER_TEMP: "/fixture",
        RAILWAY_API_TOKEN: "fixture-token",
        RAILWAY_PROJECT_ID: "fixture-project",
        RAILWAY_ENVIRONMENT_ID: "fixture-env",
        RAILWAY_CACHE_DEPLOYMENT_ID: "verified-cache",
      },
      umask() {},
    },
    core: { info() {} },
    require(name) {
      if (name === "node:fs")
        return {
          readFileSync() {
            return JSON.stringify({
              kind: "railway.config.plan",
              version: 1,
              claim: claimRequiredAfterApply && calls.includes("apply"),
              changeSet: { version: 1, changes },
            });
          },
        };
      assert.equal(name, "node:child_process");
      return {
        spawnSync(command, args) {
          assert.equal(command, "railway");
          if (args[0] === "api") {
            if (args[1].includes("buckets(first:")) {
              calls.push("inventory");
              return {
                status: 0,
                stdout: JSON.stringify({
                  data: {
                    project: {
                      id: "fixture-project",
                      buckets: {
                        pageInfo: { hasNextPage: false },
                        edges: [
                          { node: { id: "storage-id", name: "storage" } },
                          { node: { id: "state-id", name: "monitor-state" } },
                        ],
                      },
                    },
                    environment: {
                      id: "fixture-env",
                      projectId: "fixture-project",
                      unmergedChangesCount: stagedChanges,
                      config: {
                        services: {
                          indexer: {
                            source: {
                              repo: "OlympusDAO/protocol-visualizer",
                              checkSuites:
                                checkSuites &&
                                !(
                                  disableWaitDuringPlan &&
                                  calls.includes("plan")
                                ),
                            },
                          },
                        },
                        buckets: {
                          "storage-id": { region: "sjc", isCreated: true },
                          ...(!missingBucket && {
                            "state-id": { region: "sjc", isCreated: true },
                          }),
                        },
                      },
                    },
                  },
                }),
              };
            }
            calls.push("cache");
            cacheLookups++;
            if (cacheLookups === advanceMasterDuringCacheLookup)
              branchAdvanced = true;
            return {
              status: 0,
              stdout: JSON.stringify({
                data: cacheSnapshot(
                  "fixture-project",
                  "fixture-env",
                  cacheReplaced ? "superseded" : activeCache,
                  undefined,
                  activeOverlap
                    ? [
                        { id: activeCache, status: "SUCCESS" },
                        { id: "another-cache", status: "SUCCESS" },
                      ]
                    : undefined
                ),
              }),
            };
          }
          if (args[1] === "partials") {
            calls.push("ownership");
            return {
              status: 0,
              stdout: JSON.stringify({
                ok: true,
                environmentId: "fixture-env",
                iacPartials: { "service.rpc-cache": owner },
              }),
            };
          }
          if (args[1] === "plan") {
            calls.push("plan");
            assert.equal(args.includes(".railway/base.ts"), stage === "base");
            if (replaceDuringReplan && calls.includes("apply"))
              cacheReplaced = true;
            return { status: 0 };
          }
          assert.equal(args[1], "apply");
          calls.push("apply");
          if (replaceDuringApply) cacheReplaced = true;
          if (!nonconvergent) changes = [];
          return {
            status: 0,
            stdout: JSON.stringify({
              status: "applied",
              changes: [{ status: "applied" }],
            }),
          };
        },
      };
    },
  };
  const operation = stage === "base" ? "deployBase" : "deployApplications";
  try {
    await releaseModule(sandbox)[operation](sandbox);
  } catch (error) {
    error.calls = calls;
    throw error;
  }
  return calls;
}

test("native staged release requires converged base, bucket instances, and active cache before applications", async () => {
  assert.deepEqual(await stagedApply("base"), [
    "master",
    "ownership",
    "inventory",
    "plan",
    "inventory",
    "master",
    "master",
    "apply",
    "plan",
    "master",
    "inventory",
  ]);
  assert.deepEqual(await stagedApply("applications"), [
    "plan",
    "master",
    "inventory",
    "cache",
    "master",
    "cache",
    "apply",
    "cache",
    "master",
    "plan",
    "master",
    "cache",
    "master",
  ]);
  await assert.rejects(stagedApply("base", { owner: "*" }), (error) => {
    assert.match(error.message, /ownership requires migration/);
    assert.deepEqual(error.calls, ["master", "ownership"]);
    return true;
  });
  await assert.rejects(
    stagedApply("base", { disableWaitDuringPlan: true }),
    (error) => {
      assert.match(error.message, /Wait for CI/);
      assert(!error.calls.includes("apply"));
      return true;
    }
  );
  await assert.rejects(
    stagedApply("base", { missingBucket: true }),
    (error) => {
      assert.match(error.message, /bucket instance/);
      assert(!error.calls.includes("apply"));
      return true;
    }
  );
  for (const [options, reason] of [
    [{ missingBucket: true }, /bucket instance/],
    [{ checkSuites: false }, /Wait for CI/],
    [{ stagedChanges: 1 }, /staged changes/],
    [{ activeCache: "superseded" }, /no longer the sole active/],
    [{ replaceAfterCache: true }, /no longer the sole active/],
    [{ activeOverlap: true }, /no longer the sole active/],
    [{ advanceMasterDuringCacheLookup: 1 }, /branch advanced/],
  ]) {
    await assert.rejects(stagedApply("applications", options), (error) => {
      assert.match(error.message, reason);
      assert(!error.calls.includes("apply"));
      return true;
    });
  }
  for (const [options, reason, lastCalls] of [
    [
      { replaceDuringApply: true },
      /changed during application apply/,
      ["apply", "cache"],
    ],
    [
      { replaceDuringReplan: true },
      /changed after application apply/,
      ["plan", "master", "cache"],
    ],
    [
      { advanceMasterDuringCacheLookup: 2 },
      /branch advanced/,
      ["apply", "cache", "master"],
    ],
    [
      { advanceMasterDuringCacheLookup: 4 },
      /branch advanced/,
      ["plan", "master", "cache", "master"],
    ],
  ]) {
    await assert.rejects(stagedApply("applications", options), (error) => {
      assert.match(error.message, reason);
      assert(error.calls.includes("apply"));
      assert.deepEqual(error.calls.slice(-lastCalls.length), lastCalls);
      return true;
    });
  }
  for (const stage of ["base", "applications"]) {
    await assert.rejects(
      stagedApply(stage, { nonconvergent: true }),
      /pending changes after apply/
    );
    await assert.rejects(
      stagedApply(stage, { claimRequiredAfterApply: true }),
      (error) => {
        assert.match(error.message, /ownership claim/);
        assert(error.calls.includes("apply"));
        assert.deepEqual(error.calls.slice(-2), ["plan", "master"]);
        return true;
      }
    );
  }
});

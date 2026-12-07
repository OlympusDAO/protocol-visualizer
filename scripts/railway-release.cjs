class RailwayApiError extends Error {}

function railwayApi(query, variables) {
  const response = require("node:child_process").spawnSync(
    "railway",
    ["api", query, "--variables", JSON.stringify(variables), "--compact"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  try {
    if (response.error || response.status !== 0)
      throw new Error("Railway API rejected request");
    const result = JSON.parse(response.stdout);
    if (result.errors?.length || !result.data)
      throw new Error("Railway API response incomplete");
    return result.data;
  } catch {
    throw new RailwayApiError(
      "Railway API request failed; raw output withheld."
    );
  }
}

async function masterIsCurrent({ github, context }) {
  const { data: branch } = await github.rest.repos.getBranch({
    ...context.repo,
    branch: "master",
  });
  return branch.commit.sha === context.sha;
}

async function verifyCurrentMaster(release) {
  if (!(await masterIsCurrent(release)))
    throw new Error(
      "Production branch advanced; refusing to continue an outdated release."
    );
}

function cacheInstance() {
  const project = process.env.RAILWAY_PROJECT_ID;
  const env = process.env.RAILWAY_ENVIRONMENT_ID;
  if (!project || !env)
    throw new Error("Cache deployment requires an explicit Railway target.");
  const { environment } = railwayApi(
    `query($env: String!) {
      environment(id: $env) {
        id projectId serviceInstances(first: 100) {
          pageInfo { hasNextPage }
          edges { node { serviceId serviceName healthcheckPath activeDeployments { id status } } }
        }
      }
    }`,
    { env }
  );
  const instances = environment?.serviceInstances;
  if (
    environment?.id !== env ||
    environment.projectId !== project ||
    instances?.pageInfo?.hasNextPage !== false ||
    !Array.isArray(instances.edges)
  )
    throw new Error("Cannot verify the cache deployment target.");
  const matches = instances.edges
    .map(({ node }) => node)
    .filter((node) => node?.serviceName === "rpc-cache");
  const cache = matches[0];
  if (
    matches.length !== 1 ||
    !cache.serviceId ||
    cache.healthcheckPath !== "/release-health" ||
    !Array.isArray(cache.activeDeployments)
  )
    throw new Error(
      "Base infrastructure did not configure the cache release health check."
    );
  return cache;
}

function cacheDeploymentActive(deploymentId) {
  try {
    const active = cacheInstance().activeDeployments;
    return (
      active.length === 1 &&
      active[0]?.id === deploymentId &&
      active[0]?.status === "SUCCESS"
    );
  } catch (error) {
    if (error instanceof RailwayApiError) return undefined;
    throw error;
  }
}

function verifyCacheDeployment(message) {
  const deploymentId = process.env.RAILWAY_CACHE_DEPLOYMENT_ID;
  if (!deploymentId || cacheDeploymentActive(deploymentId) !== true)
    throw new Error(message);
}

function readSavedPlan() {
  try {
    return JSON.parse(
      require("node:fs").readFileSync(
        `${process.env.RUNNER_TEMP}/railway-plan.json`,
        "utf8"
      )
    );
  } catch {
    throw new Error(
      "Native Railway plan could not be read; raw output withheld."
    );
  }
}

function verifyBasePrerequisites() {
  const project = process.env.RAILWAY_PROJECT_ID;
  const env = process.env.RAILWAY_ENVIRONMENT_ID;
  const snapshot = railwayApi(
    `query($project: String!, $env: String!) {
      project(id: $project) { id buckets(first: 100) {
        edges { node { id name deletedAt } } pageInfo { hasNextPage }
      } }
      environment(id: $env) {
        id projectId unmergedChangesCount config(decryptVariables: false)
      }
    }`,
    { project, env }
  );
  const { environment } = snapshot;
  const catalog = snapshot.project?.buckets;
  let config = environment?.config;
  if (typeof config === "string") {
    try {
      config = JSON.parse(config);
    } catch {
      throw new Error(
        "Railway bucket inventory returned invalid environment config."
      );
    }
  }
  if (
    !project ||
    !env ||
    snapshot.project?.id !== project ||
    environment?.id !== env ||
    environment.projectId !== project ||
    (environment.unmergedChangesCount ?? 0) !== 0 ||
    !Array.isArray(catalog?.edges) ||
    catalog.pageInfo?.hasNextPage !== false ||
    !config?.services ||
    typeof config.services !== "object" ||
    Array.isArray(config.services) ||
    !config?.buckets ||
    typeof config.buckets !== "object" ||
    Array.isArray(config.buckets)
  )
    throw new Error(
      "Cannot verify the target bucket inventory or the environment has staged changes."
    );
  // Existing GitHub sources can otherwise start the queued commit before CI
  // finishes the dependency stage. New sources are declared checkSuites:true.
  for (const service of Object.values(config.services)) {
    if (
      service?.isDeleted !== true &&
      service?.source?.repo &&
      service.source.checkSuites !== true
    )
      throw new Error(
        "Enable Wait for CI on all existing GitHub sources before releasing infrastructure."
      );
  }
  for (const name of ["storage", "monitor-state"]) {
    const matches = catalog.edges
      .map(({ node }) => node)
      .filter((node) => node?.name === name && !node.deletedAt);
    const instance = config.buckets[matches[0]?.id];
    if (
      matches.length !== 1 ||
      !matches[0].id ||
      !instance ||
      instance.isDeleted ||
      instance.isCreated === false ||
      instance.region !== "sjc"
    )
      throw new Error(
        `Missing or invalid environment bucket instance: ${name}. Provision it separately before applying consumers.`
      );
  }
}

function verifyOwnership() {
  const result = require("node:child_process").spawnSync(
    "railway",
    ["config", "partials", "list", "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 }
  );
  let owners;
  try {
    if (result.error || result.status !== 0)
      throw new Error("Ownership lookup failed");
    const data = JSON.parse(result.stdout);
    if (
      !data.ok ||
      data.environmentId !== process.env.RAILWAY_ENVIRONMENT_ID ||
      !data.iacPartials ||
      typeof data.iacPartials !== "object" ||
      Array.isArray(data.iacPartials)
    )
      throw new Error("Ownership target could not be verified");
    owners = Object.values(data.iacPartials);
  } catch {
    throw new Error(
      "Cannot verify Railway IaC ownership; raw output withheld."
    );
  }
  if (owners.some((owner) => !["base", "applications"].includes(owner)))
    throw new Error(
      "Existing IaC ownership requires migration before applying named partials. See the Railway runbook."
    );
}

module.exports = {
  async waitForExternalChecks({ github, context, core }) {
    const { data: currentRun } = await github.rest.actions.getWorkflowRun({
      ...context.repo,
      run_id: context.runId,
    });
    if (!currentRun.check_suite_id)
      throw new Error("Cannot identify the CI workflow's own check suite.");
    // GitHub-managed CodeQL has no workflow file and uses the dynamic event.
    const requiredWorkflows = [
      [255339919, "dynamic"],
      ["audit.yml", "push"],
    ];
    for (let attempt = 0; attempt < 120; attempt++) {
      const { data: latestBranch } = await github.rest.repos.getBranch({
        ...context.repo,
        branch: "master",
      });
      if (latestBranch.commit.sha !== context.sha)
        throw new Error(
          "Production branch advanced; refusing an outdated queued release."
        );
      let workflowsPassed = true;
      for (const [workflow, event] of requiredWorkflows) {
        const { data } = await github.rest.actions.listWorkflowRuns({
          ...context.repo,
          workflow_id: workflow,
          head_sha: process.env.MERGE_COMMIT_SHA,
          event,
          per_page: 1,
        });
        const run = data.workflow_runs[0];
        if (run?.status === "completed" && run.conclusion !== "success")
          throw new Error(`${workflow}: ${run.conclusion}`);
        workflowsPassed &&=
          run?.status === "completed" && run.conclusion === "success";
      }
      if (workflowsPassed) {
        const reportedChecks = await github.paginate(
          github.rest.checks.listForRef,
          {
            ...context.repo,
            ref: process.env.MERGE_COMMIT_SHA,
            filter: "latest",
            per_page: 100,
          }
        );
        // Drift is read-only and shares this job's concurrency group. Exclude
        // its exact workflow suites, not checks with a matching display name.
        const workflowRuns = await github.paginate(
          github.rest.actions.listWorkflowRunsForRepo,
          {
            ...context.repo,
            head_sha: context.sha,
            per_page: 100,
          }
        );
        const driftSuites = new Set(
          workflowRuns
            .filter(
              (run) =>
                run.head_sha === context.sha &&
                typeof run.path === "string" &&
                run.path.split("@", 1)[0] ===
                  ".github/workflows/railway-drift.yml" &&
                !run.path.endsWith("@") &&
                ["schedule", "workflow_dispatch"].includes(run.event) &&
                run.check_suite_id
            )
            .map((run) => run.check_suite_id)
        );
        // This release job and a queued drift job cannot finish until the gate returns.
        const checks = reportedChecks.filter(
          (check) =>
            check.check_suite?.id !== currentRun.check_suite_id &&
            !driftSuites.has(check.check_suite?.id)
        );
        const failedCheck = checks.find(
          (check) =>
            check.status === "completed" &&
            !["success", "neutral", "skipped"].includes(check.conclusion)
        );
        if (failedCheck)
          throw new Error(`${failedCheck.name}: ${failedCheck.conclusion}`);
        const reportedStatuses = await github.paginate(
          github.rest.repos.listCommitStatusesForRef,
          {
            ...context.repo,
            ref: process.env.MERGE_COMMIT_SHA,
            per_page: 100,
          }
        );
        // Newest first. Railway deploys wait for this workflow, so its statuses cannot gate this apply.
        const latestStatuses = new Map();
        for (const status of reportedStatuses) {
          const name = status.context.toLowerCase();
          if (
            !name.startsWith("protocol-visualizer - ") &&
            !latestStatuses.has(name)
          )
            latestStatuses.set(name, status);
        }
        const statuses = [...latestStatuses.values()];
        const failedStatus = statuses.find((status) =>
          ["failure", "error"].includes(status.state)
        );
        if (failedStatus)
          throw new Error(`${failedStatus.context}: ${failedStatus.state}`);
        if (
          checks.length > 0 &&
          checks.every((check) => check.status === "completed") &&
          statuses.every((status) => status.state === "success")
        ) {
          // Recheck after the wait, before dependency installation or Railway token use.
          const { data: branch } = await github.rest.repos.getBranch({
            ...context.repo,
            branch: "master",
          });
          if (branch.commit.sha !== context.sha)
            throw new Error(
              "Production branch advanced; refusing an outdated queued release before dependency installation or Railway token use."
            );
          core.info(
            "Native CI jobs and external checks passed; production infrastructure apply may proceed."
          );
          return;
        }
      }
      core.info(
        "Waiting for dependency audit, CodeQL and external commit checks on the merge commit."
      );
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
    throw new Error(
      "Timed out waiting for external checks; production infrastructure was not applied."
    );
  },
  async deployBase({ github, context, core }) {
    const release = { github, context, core, base: true };
    await verifyCurrentMaster(release);
    verifyOwnership();
    verifyBasePrerequisites();
    await module.exports.plan(release);
    verifyBasePrerequisites();
    await module.exports.verify(release);
    await module.exports.apply(release);
    await module.exports.plan(release);
    await module.exports.verify(release);
    const replan = readSavedPlan();
    if (replan.changeSet.changes.length || replan.claim === true)
      throw new Error(
        "Base infrastructure still has pending changes after apply or requires an ownership claim."
      );
    verifyBasePrerequisites();
  },
  async deployCache({ github, context, core }) {
    const { mkdirSync, mkdtempSync, rmSync } = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const cache = cacheInstance();
    await verifyCurrentMaster({ github, context });
    process.umask(0o077);
    const directory = mkdtempSync(
      `${process.env.RUNNER_TEMP}/visualizer-cache-release-`
    );
    let deploymentId;
    try {
      const run = (command, args) => {
        const result = spawnSync(command, args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 120000,
        });
        if (result.error || result.status !== 0)
          throw new Error(
            "Merged cache source upload failed; raw output withheld."
          );
        return result.stdout;
      };
      mkdirSync(`${directory}/source`, { mode: 0o700 });
      run("git", [
        "archive",
        "--format=tar",
        `--output=${directory}/source.tar`,
        context.sha,
      ]);
      run("tar", [
        "-xf",
        `${directory}/source.tar`,
        "-C",
        `${directory}/source`,
      ]);
      await verifyCurrentMaster({ github, context });
      const output = run("railway", [
        "up",
        `${directory}/source`,
        "--path-as-root",
        "--detach",
        "--json",
        "--project",
        process.env.RAILWAY_PROJECT_ID,
        "--environment",
        process.env.RAILWAY_ENVIRONMENT_ID,
        "--service",
        cache.serviceId,
      ]);
      try {
        deploymentId = JSON.parse(output).deploymentId;
      } catch {
        throw new Error(
          "Cache deployment response was malformed; raw output withheld."
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    if (typeof deploymentId !== "string" || !deploymentId.trim())
      throw new Error(
        "Railway returned no ID for the merged cache deployment."
      );
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
      await verifyCurrentMaster({ github, context });
      let deployment;
      try {
        ({ deployment } = railwayApi(
          `query($id: String!) { deployment(id: $id) { id status serviceId environmentId } }`,
          { id: deploymentId }
        ));
      } catch {
        // The upload can return before backboard registers the deployment.
      }
      if (!deployment) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }
      if (
        deployment?.id !== deploymentId ||
        deployment.serviceId !== cache.serviceId ||
        deployment.environmentId !== process.env.RAILWAY_ENVIRONMENT_ID
      )
        throw new Error("Cannot verify the merged cache deployment identity.");
      if (
        [
          "FAILED",
          "CRASHED",
          "REMOVED",
          "SKIPPED",
          "CANCELED",
          "CANCELLED",
        ].includes(deployment.status)
      )
        throw new Error(
          "Merged cache deployment failed; application changes were withheld."
        );
      if (
        deployment.status === "SUCCESS" &&
        cacheDeploymentActive(deploymentId)
      ) {
        if (Date.now() >= deadline) break;
        core.setOutput("deployment-id", deploymentId);
        core.info(
          "Merged cache deployment passed the PostgreSQL and nine historical RPC checks."
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    throw new Error(
      "Timed out waiting for the merged cache deployment; application changes were withheld."
    );
  },
  async deployApplications({ github, context, core }) {
    const release = { github, context, core };
    await module.exports.plan(release);
    await module.exports.verify(release);
    verifyBasePrerequisites();
    verifyCacheDeployment(
      "The verified cache deployment is no longer the sole active successful deployment; refusing application apply."
    );
    await module.exports.apply(release);
    await module.exports.plan(release);
    await module.exports.verify(release);
    const replan = readSavedPlan();
    if (replan.changeSet.changes.length || replan.claim === true)
      throw new Error(
        "Applications still have pending changes after apply or require an ownership claim."
      );
    verifyCacheDeployment(
      "The verified cache deployment changed after application apply; inspect the target before any retry."
    );
    await verifyCurrentMaster(release);
  },
  async plan({ core, base = false }) {
    if (!process.env.RAILWAY_PROJECT_ID || !process.env.RAILWAY_ENVIRONMENT_ID)
      throw new Error(
        "Set explicit RAILWAY_PROJECT_ID and RAILWAY_ENVIRONMENT_ID for production apply."
      );
    if (!process.env.RAILWAY_API_TOKEN)
      throw new Error(
        "Set the production environment-only RAILWAY_DEPLOY_TOKEN secret."
      );
    // Authoring evaluation can use this token; run only trusted merged code.
    // Native saved plans and captured output may contain private values.
    process.umask(0o077);
    const planned = require("node:child_process").spawnSync(
      "railway",
      [
        "config",
        "plan",
        ...(base ? ["--file", ".railway/base.ts"] : []),
        "--environment",
        process.env.RAILWAY_ENVIRONMENT_ID,
        "--out",
        `${process.env.RUNNER_TEMP}/railway-plan.json`,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
        // The SDK's native evaluator uses $_ to find the Railway CLI version.
        // A Node caller inherits its own executable here, not the pinned CLI.
        env: { ...process.env, _: "railway" },
      }
    );
    if (planned.error || planned.status !== 0)
      throw new Error("Native Railway plan failed; raw output withheld.");
    core.info("Fresh native production plan saved privately for this release.");
  },
  async verify({ github, context }) {
    const plan = readSavedPlan();
    // Native apply binds environment/sourceTree/ETag/hash to this saved plan.
    // CLI 5.75 source updates can redeploy a database despite severity=safe.
    // Both database image transitions require separate operator approval.
    if (
      plan.kind !== "railway.config.plan" ||
      plan.version !== 1 ||
      plan.changeSet?.version !== 1 ||
      (plan.claim !== undefined && typeof plan.claim !== "boolean") ||
      !Array.isArray(plan.changeSet.changes)
    ) {
      throw new Error(
        "Unsupported saved plan change set; refusing automatic production apply."
      );
    }
    for (const change of plan.changeSet.changes) {
      if (
        !change ||
        typeof change.kind !== "string" ||
        typeof change.address !== "string"
      ) {
        throw new Error(
          "Incomplete saved plan change; refusing automatic production apply."
        );
      }
      if (
        ["database.", "volume.", "bucket."].some((prefix) =>
          change.address.startsWith(prefix)
        ) &&
        change.kind === "resource.delete"
      )
        throw new Error(
          "Persistent resource deletion is blocked in automatic releases."
        );
      // Railway CLI issue #1346 tracks bucket creates that leave no environment instance.
      if (
        change.kind === "resource.create" &&
        change.address.startsWith("bucket.")
      ) {
        throw new Error(
          `Automatic production apply blocked for ${change.address}. Provision its bucket instance in the target environment, then generate a fresh plan.`
        );
      }
      if (
        ["database.Postgres", "database.rpc-cache-postgres"].includes(
          change.address
        ) &&
        change.kind === "resource.update" &&
        change.field === "source" &&
        (typeof change.before?.image !== "string" ||
          typeof change.after?.image !== "string" ||
          change.before.image !== change.after.image)
      ) {
        throw new Error(
          "Database image transition requires a separately approved manual reset/reindex and native apply; automatic production apply is blocked."
        );
      }
    }
    await verifyCurrentMaster({ github, context });
  },
  async apply({ github, context, core, base = false }) {
    if (!process.env.RAILWAY_API_TOKEN)
      throw new Error(
        "Set the production environment-only RAILWAY_DEPLOY_TOKEN secret."
      );
    const savedPlan = readSavedPlan();
    await verifyCurrentMaster({ github, context });
    if (!base) {
      // Recheck the cache immediately after the final master lookup. Neither
      // lookup is atomic with native apply, which binds configuration only.
      verifyCacheDeployment(
        "The verified cache deployment is no longer the sole active successful deployment; refusing application apply."
      );
    }
    // Native 5.75 saved-plan apply can exit zero on failed/partial results.
    // Keep both streams private: outputs/diagnostics can contain secrets.
    const applied = require("node:child_process").spawnSync(
      "railway",
      [
        "config",
        "apply",
        "--environment",
        process.env.RAILWAY_ENVIRONMENT_ID,
        "--plan",
        `${process.env.RUNNER_TEMP}/railway-plan.json`,
        "--yes",
        "--json",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    if (applied.error || applied.status !== 0)
      throw new Error(
        "Native Railway apply failed; raw output withheld. Verify the target before any retry."
      );
    if (!base) {
      verifyCacheDeployment(
        "The verified cache deployment changed during application apply; inspect the target before any retry."
      );
      await verifyCurrentMaster({ github, context });
    }
    let result;
    try {
      result = JSON.parse(applied.stdout);
    } catch {
      throw new Error(
        "Native Railway apply returned malformed JSON; raw output withheld."
      );
    }
    const accepted = new Set(["applied", "noop"]);
    if (
      !accepted.has(result?.status) ||
      !Array.isArray(result.changes) ||
      !result.changes.every((change) => accepted.has(change?.status)) ||
      result.diagnostics?.some(
        (diagnostic) => diagnostic?.severity === "error"
      ) ||
      (result.status === "applied" &&
        savedPlan.changeSet?.changes?.length > 0 &&
        result.changes.length === 0)
    ) {
      throw new Error(
        "Native Railway apply did not report applied/noop for the result and every change; raw output withheld. Do not retry blindly."
      );
    }
    if (result.status === "noop") {
      if (
        result.changes.length !== 0 ||
        !Array.isArray(savedPlan?.changeSet?.changes) ||
        savedPlan.changeSet.changes.length !== 0
      )
        throw new Error(
          "Native Railway no-op requires an empty saved plan and empty result."
        );
    }
    core.info(
      "Native apply result accepted. Deployment acceptance still requires a fresh read-only plan and complete HTTP/TCP inventory."
    );
  },
};

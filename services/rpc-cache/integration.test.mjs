// Uses real eRPC/Postgres images and a counted fixture upstream; no provider keys.
// Only uniquely named containers/networks created here are removed.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../../apps/indexer/scripts/register-typescript.mjs";
import { test } from "node:test";
import { inspect, promisify } from "node:util";
import { parse } from "yaml";

const runFile = promisify(execFile);
const zeroWord = `0x${"00".repeat(32)}`;
const requireIndexer = createRequire(
  new URL("../../apps/indexer/package.json", import.meta.url)
);
const { toFunctionSelector } = requireIndexer("viem");
const { readPinnedModuleDependencies } = await import(
  "../../apps/indexer/src/events/module-dependencies.ts"
);
const { getPublicClient } = await import(
  "../../apps/indexer/src/events/rpc.ts"
);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: this Docker integration runs outside Turbo.
const skipReset = process.env.RPC_CACHE_TEST_SKIP_RESET === "1";
const moduleSelector = toFunctionSelector("getModuleForKeycode(bytes5)");
const dependentsSelector = toFunctionSelector(
  "moduleDependents(bytes5,uint256)"
);
const moduleAddress = `0x${"22".repeat(20)}`;
const dependentAddress = `0x${"33".repeat(20)}`;
const encodedAddress = (address) => `0x${address.slice(2).padStart(64, "0")}`;
const panic = (code) =>
  `0x4e487b71${BigInt(code).toString(16).padStart(64, "0")}`;
const dependencyCases = [
  {
    name: "bare revert code 3",
    error: { code: 3, message: "execution reverted" },
    success: true,
  },
  {
    name: "bare revert code -32000",
    error: { code: -32000, message: "execution reverted" },
    success: true,
  },
  {
    name: "Panic bounds",
    error: { code: 3, message: "execution reverted", data: panic(0x32) },
    success: true,
  },
  {
    name: "reasoned revert",
    error: { code: 3, message: "execution reverted: fixture-url-secret" },
  },
  {
    name: "other execution failure",
    error: { code: 3, message: "out of gas fixture-query-secret" },
  },
  {
    name: "other panic",
    error: { code: 3, message: "execution reverted", data: panic(0x11) },
  },
  {
    name: "custom error",
    error: { code: 3, message: "execution reverted", data: "0x12345678" },
  },
  {
    name: "generic RPC failure",
    error: { code: -32000, message: "fixture-url-secret" },
  },
  { name: "transport failure", disconnect: true },
].map((entry, index) => ({
  ...entry,
  kernel: `0x${(0xc0 + index).toString(16).padStart(40, "0")}`,
}));

const ids = [1, 10, 42161, 8453, 80094, 4663, 11155111, 421614, 84532];
const releaseBlocks = new Map(
  parse(
    readFileSync(
      new URL("../../apps/indexer/config.yaml", import.meta.url),
      "utf8"
    )
  ).chains.map(({ id, start_block }) => [id, `0x${start_block.toString(16)}`])
);
const keyFor = (value) =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => a.localeCompare(b))
        )
      : v
  );
const pgImage =
  "postgres:18.6-alpine3.24@sha256:9ba53c7d41ea093baf5c1ba635ba5434c4f979880527d49bb7d9237d3193085b";
const image = "protocol-visualizer/rpc-cache:local";
const indexerImage = "protocol-visualizer/indexer:local";
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  }).trim();
const dockerLogs = (name) => {
  const result = spawnSync("docker", ["logs", name], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("docker logs failed");
  return `${result.stdout}${result.stderr}`;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(check, message, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    try {
      if (await check()) return;
    } catch {}
    await wait(200);
  }
  throw new Error(message);
}

// Kept outside tests/*.test.mjs so regular builds do not require Docker.
test("indexer image runs Tini as PID 1 and supports a non-root administrative shell", () => {
  const name = `pv-indexer-shell-${process.pid}-${Date.now()}`;
  try {
    docker(
      "run",
      "--pull=never",
      "-d",
      "--name",
      name,
      indexerImage,
      "-e",
      "setInterval(() => {}, 1000)"
    );
    const result = JSON.parse(
      docker(
        "exec",
        name,
        "/bin/sh",
        "-c",
        'exec /usr/local/bin/node -e \'console.log(JSON.stringify({node:process.version,uid:process.getuid(),pid1:require("node:fs").readFileSync("/proc/1/comm","utf8").trim()}))\''
      )
    );
    assert.equal(
      result.node,
      `v${readFileSync(new URL("../../.node-version", import.meta.url), "utf8").trim()}`
    );
    assert.equal(result.uid, 65532);
    assert.equal(result.pid1, "tini");
  } finally {
    docker("rm", "-f", "-v", name);
  }
});

test("indexer image loads every handler and its runtime imports offline", () => {
  const result = docker(
    "run",
    "--pull=never",
    "--rm",
    "--network=none",
    "-e",
    "NODE_ENV=development",
    "-e",
    "ENVIO_HASURA=false",
    "-e",
    "ENVIO_API_TOKEN=fixture",
    "-e",
    "ENVIO_RPC_MODE=fallback",
    ...ids.flatMap((chain) => [
      "-e",
      `ENVIO_RPC_URL_${chain}=http://127.0.0.1:1`,
    ]),
    indexerImage,
    "--import",
    "./scripts/typescript-loader.mjs",
    "--input-type=module",
    "-e",
    'globalThis.fetch=()=>{throw Error("Handler registration must remain offline");}; await import("./src/EventHandlers.ts"); console.log("Handlers loaded");'
  );
  assert.equal(result, "Handlers loaded");
});

test("pinned eRPC read-through persistence, finality, isolation and safe errors", {
  // The one-credit startup may require native upstream initialization retries.
  timeout: 480_000,
}, async () => {
  const prefix = `pv-rpc-test-${process.pid}-${Date.now()}`;
  const counts = new Map();
  const admissions = [];
  let recoveryFailures = 1;
  const throttleFailures = new Map([
    ["0x4291", 1],
    ["0x4292", 2],
    ["0x4293", 2],
  ]);
  const throttleKernel = `0x${"e1".repeat(20)}`;
  const scratch = mkdtempSync(join(tmpdir(), "pv-rpc-throttle-"));
  let unknownFinality = true;
  let blockReleaseProbe = true;
  let slowReleaseProbe = false;
  let slowReleaseRequests = 0;
  const upstream = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url.startsWith("/hasura/")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: "success" }));
      return;
    }
    const chainId = Number(req.url.split("/")[1]);
    const provider = req.url.includes("/secondary/") ? "secondary" : "primary";
    let httpThrottled = false;
    const respond = (rpc) => {
      const key = keyFor([chainId, rpc.method, rpc.params]);
      admissions.push({
        second: Math.floor(Date.now() / 1000),
        chainId,
        method: rpc.method,
        provider,
        key,
      });
      counts.set(key, (counts.get(key) || 0) + 1);
      const params = rpc.params || [];
      const data = params[0]?.data;
      if (
        blockReleaseProbe &&
        chainId === 4663 &&
        rpc.method === "eth_getBalance" &&
        params[1] === releaseBlocks.get(chainId)
      )
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32000, message: "historical state is not available" },
        };
      if (
        rpc.method === "eth_call" &&
        ((throttleFailures.get(data) ?? 0) > 0 ||
          params[0]?.to?.toLowerCase() === throttleKernel ||
          (data === "0xfade" && provider === "primary"))
      ) {
        if (throttleFailures.has(data))
          throttleFailures.set(data, throttleFailures.get(data) - 1);
        httpThrottled = data !== "0x4293";
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          error: {
            code: 429,
            message:
              "Too Many Requests: throughput exceeded fixture-url-secret",
          },
        };
      }
      if (rpc.method === "eth_call" && params[0]?.data === "0xdddd")
        return null;
      let result;
      let error;
      switch (rpc.method) {
        case "eth_chainId":
          result = `0x${chainId.toString(16)}`;
          break;
        case "eth_syncing":
          result = false;
          break;
        case "eth_blockNumber":
          result = "0x100000";
          break;
        case "eth_getBlockByNumber": {
          if (params[0] === "finalized" && chainId === 10 && unknownFinality) {
            error = { code: -32602, message: "finalized not supported" };
            break;
          }
          const number = ["latest", "pending"].includes(params[0])
            ? "0x100000"
            : params[0] === "finalized"
              ? "0x80000"
              : params[0];
          result = {
            number,
            hash: `0x${"ab".repeat(32)}`,
            parentHash: `0x${"cd".repeat(32)}`,
            timestamp: "0x65000000",
            transactions: [],
            uncles: [],
            receiptsRoot: `0x${"ef".repeat(32)}`,
          };
          break;
        }
        case "eth_call": {
          const fixture = dependencyCases.find(
            (entry) => entry.kernel === params[0]?.to?.toLowerCase()
          );
          if (fixture && params[0].data.startsWith(moduleSelector)) {
            result = encodedAddress(moduleAddress);
            break;
          }
          if (fixture && params[0].data.startsWith(dependentsSelector)) {
            if (BigInt(`0x${params[0].data.slice(-64)}`) === 0n)
              result = encodedAddress(dependentAddress);
            else if (fixture.disconnect) return null;
            else error = fixture.error;
            break;
          }
          if (params[0]?.data === "0xcafe" && recoveryFailures-- > 0) {
            error = { code: -32005, message: "rate limit fixture-url-secret" };
            break;
          }
          if (params[0]?.data === "0xaaaa")
            error = {
              code: -32000,
              message:
                "required historical state is not available fixture-url-secret",
            };
          else if (params[0]?.data === "0xeeee")
            error = {
              code: -32000,
              message: "fixture-url-secret fixture-query-secret",
              data: { url: "fixture-url-secret", key: "fixture-query-secret" },
            };
          else if (params[0]?.data === "0xeee1")
            error = { code: -32602, message: " \tInTeRnAl ErRoR\n" };
          else if (params[0]?.data === "0xeee2")
            error = {
              code: -32602,
              message: "Internal error fixture-url-secret fixture-query-secret",
            };
          else if (data === "0x0000") result = "0x";
          else if (data === "0x0001") result = zeroWord;
          else if (data === "0xbbbb") result = null;
          else if (data === "0xabcd") result = "0xabcd";
          else result = "0x1234";
          break;
        }
        case "eth_estimateGas":
          error = {
            code: 3,
            message: "execution reverted fixture-url-secret",
            data: "0x08c379a0",
          };
          break;
        case "eth_getCode":
          result = "0x";
          break;
        case "eth_getLogs":
          result = [];
          break;
        case "eth_getBalance":
          result = "0x0";
          break;
        case "eth_getStorageAt":
          result = `0x${"00".repeat(32)}`;
          break;
        case "eth_getTransactionReceipt":
          result = null;
          break;
        default:
          error = { code: -32601, message: "fixture method unsupported" };
      }
      return {
        jsonrpc: "2.0",
        id: rpc.id,
        ...(error ? { error } : { result }),
      };
    };
    const data = JSON.parse(raw);
    const response = Array.isArray(data) ? data.map(respond) : respond(data);
    if (
      slowReleaseProbe &&
      chainId === 1 &&
      (Array.isArray(data) ? data : [data]).some(
        (rpc) =>
          rpc.method === "eth_getBalance" &&
          rpc.params?.[0]?.toLowerCase() ===
            "0x000000000000000000000000000000000000dead"
      )
    ) {
      slowReleaseRequests++;
      await wait(5000);
    }
    if (
      response === null ||
      (Array.isArray(response) && response.includes(null))
    ) {
      req.socket.destroy();
      return;
    }
    res.setHeader("content-type", "application/json");
    if (httpThrottled) {
      res.statusCode = 429;
      res.setHeader("retry-after", "1");
    }
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => upstream.listen(0, "0.0.0.0", resolve));
  const port = upstream.address().port;
  const pg = `${prefix}-cache-db`;
  const erpc = `${prefix}-erpc`;
  const envioPg = `${prefix}-envio-db`;
  const created = [];
  try {
    docker("network", "create", prefix);
    for (const name of skipReset ? [pg] : [pg, envioPg]) {
      docker(
        "run",
        "--pull=never",
        "-d",
        "--name",
        name,
        "--network",
        prefix,
        "--tmpfs",
        "/var/lib/postgresql",
        "-e",
        "POSTGRES_PASSWORD=fixture",
        "-e",
        "PGDATA=/var/lib/postgresql/18/docker",
        pgImage
      );
      created.push(name);
      await eventually(() => {
        docker("exec", name, "pg_isready", "-U", "postgres");
        return true;
      }, "Postgres did not start");
    }
    const env = [
      "-e",
      `RPC_CACHE_DATABASE_URL= postgresql://postgres:fixture@${pg}:5432/postgres `,
      "-e",
      "RPC_CACHE_MAX_RPS=1000",
    ];
    for (const id of ids)
      env.push(
        "-e",
        `UPSTREAM_RPC_URL_${id}=http://host.docker.internal:${port}/${id}/fixture-url-secret?key=fixture-query-secret`
      );
    docker(
      "run",
      "--pull=never",
      "-d",
      "--name",
      erpc,
      "--network",
      prefix,
      "--add-host",
      "host.docker.internal:host-gateway",
      "-p",
      "127.0.0.1::4000",
      ...env,
      image
    );
    created.push(erpc);
    const hostPort = docker("port", erpc, "4000/tcp").split(":").at(-1);
    let base = `http://127.0.0.1:${hostPort}`;
    const health = () => fetch(`${base}/healthcheck`).then((r) => r.ok);
    await eventually(
      health,
      "eRPC did not start; inspect only this test container"
    );
    const releaseHealth = () =>
      fetch(`${base}/release-health`, { signal: AbortSignal.timeout(6000) });
    const releaseFailure = (reason) =>
      eventually(async () => {
        const response = await releaseHealth();
        return (
          response.status === 503 && (await response.text()).trim() === reason
        );
      }, `Release health did not report: ${reason}`);
    const probedChains = (start) =>
      new Set(
        admissions
          .slice(start)
          .filter(({ method, key, chainId }) => {
            const [, , params] = JSON.parse(key);
            return (
              method === "eth_getBalance" &&
              params?.[0]?.toLowerCase() ===
                "0x000000000000000000000000000000000000dead" &&
              params?.[1] === releaseBlocks.get(chainId)
            );
          })
          .map(({ chainId }) => chainId)
      );
    await eventually(
      () =>
        docker(
          "exec",
          pg,
          "psql",
          "-U",
          "postgres",
          "-Atc",
          "SELECT to_regclass('rpc_cache')"
        ) === "rpc_cache",
      "Cache table did not initialize"
    );
    const cacheProbeSql = (sql) =>
      docker(
        "exec",
        "-e",
        "PGOPTIONS=-c default_transaction_read_only=off",
        pg,
        "psql",
        "-U",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-Atc",
        sql
      );
    const setReadOnly = (mode) =>
      cacheProbeSql(
        `ALTER DATABASE postgres SET default_transaction_read_only = ${mode}`
      );
    cacheProbeSql(`
      INSERT INTO rpc_cache (partition_key, range_key, value)
      VALUES ('pv-release-health', 'existing', decode('012345', 'hex'));
    `);
    const probeRows = () =>
      JSON.parse(
        cacheProbeSql(`
        SELECT COALESCE(json_agg(json_build_array(range_key, encode(value, 'hex'), expires_at)
          ORDER BY range_key), '[]') FROM rpc_cache WHERE partition_key = 'pv-release-health';
      `)
      );
    const existingProbeRows = [["existing", "012345", null]];
    blockReleaseProbe = false;
    const dbProbeStart = admissions.length;
    setReadOnly("on");
    await releaseFailure("cache database check failed");
    setReadOnly("off");
    // The role retains table privileges, but a write can still be rejected.
    cacheProbeSql(`
      CREATE FUNCTION reject_release_probe() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture cache write rejected'; END; $$;
      CREATE TRIGGER reject_release_probe BEFORE INSERT ON rpc_cache
      FOR EACH ROW WHEN (NEW.partition_key = 'pv-release-health')
      EXECUTE FUNCTION reject_release_probe();
    `);
    await releaseFailure("cache database check failed");
    cacheProbeSql(`
      DROP TRIGGER reject_release_probe ON rpc_cache;
      DROP FUNCTION reject_release_probe();
      CREATE FUNCTION discard_release_probe() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        DELETE FROM rpc_cache WHERE partition_key = NEW.partition_key
          AND range_key = NEW.range_key;
        RETURN NULL;
      END; $$;
      CREATE TRIGGER discard_release_probe AFTER INSERT ON rpc_cache
      FOR EACH ROW WHEN (NEW.partition_key = 'pv-release-health')
      EXECUTE FUNCTION discard_release_probe();
    `);
    // The INSERT reports success but the committed row cannot be read back.
    await releaseFailure("cache database check failed");
    cacheProbeSql(`
      DROP TRIGGER discard_release_probe ON rpc_cache;
      DROP FUNCTION discard_release_probe();
      CREATE FUNCTION reject_release_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture cache update rejected'; END; $$;
      CREATE TRIGGER reject_release_update BEFORE UPDATE ON rpc_cache
      FOR EACH ROW WHEN (NEW.partition_key = 'pv-release-health')
      EXECUTE FUNCTION reject_release_update();
    `);
    // The initial probe row can persist even when existing-row upserts fail.
    await releaseFailure("cache database check failed");
    cacheProbeSql(`
      DROP TRIGGER reject_release_update ON rpc_cache;
      DROP FUNCTION reject_release_update();
      CREATE FUNCTION discard_release_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RETURN OLD; END; $$;
      CREATE TRIGGER discard_release_update BEFORE UPDATE ON rpc_cache
      FOR EACH ROW WHEN (NEW.partition_key = 'pv-release-health')
      EXECUTE FUNCTION discard_release_update();
    `);
    // The update reports success but does not persist the new probe value.
    await releaseFailure("cache database check failed");
    cacheProbeSql(`
      DROP TRIGGER discard_release_update ON rpc_cache;
      DROP FUNCTION discard_release_update();
    `);
    assert.deepEqual(probeRows(), existingProbeRows);
    assert.equal(
      probedChains(dbProbeStart).size,
      0,
      "database failure must precede archive probes"
    );
    blockReleaseProbe = true;
    const blockedProbeStart = admissions.length;
    await releaseFailure("cache historical RPC check failed");
    assert(
      probedChains(blockedProbeStart).has(4663),
      "unavailable archive was probed"
    );
    blockReleaseProbe = false;
    slowReleaseProbe = true;
    const lateDbProbeStart = admissions.length;
    assert.equal((await releaseHealth()).status, 503);
    await eventually(
      () => slowReleaseRequests === 1,
      "slow archive request did not start"
    );
    setReadOnly("on");
    await releaseFailure("cache database check failed");
    assert.deepEqual(probedChains(lateDbProbeStart), new Set(ids));
    assert.deepEqual(probeRows(), existingProbeRows);
    setReadOnly("off");
    slowReleaseRequests = 0;
    const healthyProbeStart = admissions.length;
    await eventually(
      async () => (await releaseHealth()).status === 204,
      "Release health did not confirm the cache database and all nine routes"
    );
    slowReleaseProbe = false;
    assert.equal(
      slowReleaseRequests,
      1,
      "accept a slow valid archive response"
    );
    assert.deepEqual(
      probedChains(healthyProbeStart),
      new Set(ids),
      "release probe must reach every configured chain"
    );
    assert.deepEqual(probeRows(), existingProbeRows);
    blockReleaseProbe = true;
    setReadOnly("on");
    const latchedProbeStart = admissions.length;
    assert.equal((await releaseHealth()).status, 204);
    assert.equal(
      probedChains(latchedProbeStart).size,
      0,
      "latched activation should not repeat archive checks"
    );
    setReadOnly("off");
    blockReleaseProbe = false;
    assert.deepEqual(probeRows(), existingProbeRows);
    cacheProbeSql(
      "DELETE FROM rpc_cache WHERE partition_key = 'pv-release-health' AND range_key = 'existing'"
    );
    console.log(
      "Release health fixture: read-only/rejected/discarded inserts and updates fail specifically; storage becoming read-only during archive probes fails; all nine historical blocks pass, including a five-second response; probe-owned rows removed; later 204 latched."
    );
    let requestId = 0;
    const rpc = async (chainId, method, params) => {
      const response = await fetch(`${base}/pv/evm/${chainId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++requestId,
          method,
          params,
        }),
      });
      const text = await response.text();
      assert(
        !text.includes("fixture-url-secret") &&
          !text.includes("fixture-query-secret"),
        "upstream URL leaked to client"
      );
      return {
        body: JSON.parse(text),
        cached: response.headers.get("x-erpc-cache"),
      };
    };
    const count = (id, method, params) =>
      counts.get(keyFor([id, method, params])) || 0;
    const cacheQuery = (sql) =>
      docker("exec", pg, "psql", "-U", "postgres", "-Atc", sql);
    const cacheRows = (id, method) =>
      Number(
        cacheQuery(
          `SELECT count(*) FROM rpc_cache WHERE partition_key LIKE 'evm:${id}:%' AND range_key LIKE '${method}:%'`
        )
      );
    await eventually(
      () =>
        docker(
          "exec",
          pg,
          "psql",
          "-U",
          "postgres",
          "-Atc",
          "SELECT to_regclass('public.rpc_cache') IS NOT NULL"
        ) === "t",
      "eRPC PostgreSQL cache schema was not initialized"
    );
    // Let each network discover its genuine finalized head before historical reads.
    await eventually(
      () =>
        ids
          .filter((id) => id !== 10)
          .every(
            (id) => count(id, "eth_getBlockByNumber", ["finalized", false]) > 0
          ),
      "finality pollers did not run for all chains"
    );
    await wait(500);
    const call = [{ to: `0x${"11".repeat(20)}`, data: "0x1234" }, "0x100"];
    const cachedPair = async (id, method, params) => {
      const before = count(id, method, params);
      const persistedBefore = cacheRows(id, method);
      const first = await rpc(id, method, params);
      assert.equal(first.body.error, undefined, JSON.stringify(first.body));
      assert.equal(
        count(id, method, params),
        before + 1,
        "first read must reach upstream"
      );
      // Cache writes run asynchronously. Observe their PostgreSQL completion
      // without issuing duplicate RPCs that could hide a broken first write.
      await eventually(
        () => cacheRows(id, method) > persistedBefore,
        `first response did not persist (${id}:${method})`
      );
      assert.equal((await rpc(id, method, params)).cached, "HIT");
      assert.equal(
        count(id, method, params),
        before + 1,
        `repeat read must avoid upstream (${id}:${method})`
      );
      return first.body.result;
    };
    for (const id of ids.filter((id) => id !== 10))
      await cachedPair(id, "eth_call", call);
    await cachedPair(1, "eth_call", [call[0], "0x101"]);
    await cachedPair(1, "eth_call", [{ ...call[0], data: "0x1235" }, "0x100"]);
    assert.equal(
      await cachedPair(1, "eth_call", [
        { ...call[0], data: "0x0000" },
        "0x100",
      ]),
      "0x"
    );
    assert.equal(
      await cachedPair(1, "eth_call", [
        { ...call[0], data: "0x0001" },
        "0x100",
      ]),
      zeroWord
    );
    await cachedPair(1, "eth_getCode", [call[0].to, "0x100"]);
    await cachedPair(1, "eth_getBalance", [call[0].to, "0x100"]);
    const logs = [
      { fromBlock: "0x100", toBlock: "0x102", address: call[0].to, topics: [] },
    ];
    assert.deepEqual(await cachedPair(1, "eth_getLogs", logs), []);
    await cachedPair(1, "eth_getLogs", [{ ...logs[0], toBlock: "0x103" }]);

    const nullCall = [{ ...call[0], data: "0xbbbb" }, "0x100"];
    for (let i = 0; i < 2; i++) {
      const result = await rpc(1, "eth_call", nullCall);
      assert.equal(result.cached, "MISS");
      assert.equal(result.body.result, null);
    }
    assert.equal(count(1, "eth_call", nullCall), 2);
    const nullRows = () =>
      cacheQuery(
        "SELECT count(*) FROM rpc_cache WHERE value = convert_to('null', 'UTF8')"
      );

    const legacyCall = [{ ...call[0], data: "0xabcd" }, "0x100"];
    assert.equal(await cachedPair(1, "eth_call", legacyCall), "0xabcd");
    const legacyValue = `value = convert_to('"0xabcd"', 'UTF8')`;
    const legacyRows = () =>
      cacheQuery(`SELECT count(*) FROM rpc_cache WHERE ${legacyValue}`);
    assert.equal(legacyRows(), "1");
    assert.equal(nullRows(), "0");
    assert.equal(
      cacheQuery(`WITH seeded AS (
        UPDATE rpc_cache SET value = convert_to('null', 'UTF8') WHERE ${legacyValue} RETURNING 1
      ) SELECT count(*) FROM seeded`),
      "1"
    );
    const refetched = await rpc(1, "eth_call", legacyCall);
    assert.equal(refetched.cached, "MISS");
    assert.equal(refetched.body.result, "0xabcd");
    assert.equal(count(1, "eth_call", legacyCall), 2);
    await eventually(
      () => legacyRows() === "1",
      "Refetched result was not cached"
    );
    const repaired = await rpc(1, "eth_call", legacyCall);
    assert.equal(repaired.cached, "HIT");
    assert.equal(repaired.body.result, "0xabcd");
    assert.equal(nullRows(), "0");

    const bypassPair = async (id, method, params, expectError = false) => {
      const before = count(id, method, params);
      for (let i = 0; i < 2; i++) {
        const result = await rpc(id, method, params);
        assert.notEqual(result.cached, "HIT");
        assert.equal(
          Boolean(result.body.error),
          expectError,
          JSON.stringify(result.body)
        );
      }
      assert(
        count(id, method, params) >= before + 2,
        "bypassed reads must reach upstream"
      );
    };
    for (const tag of ["latest", "pending", "finalized", "safe", "0x90000"])
      await bypassPair(1, "eth_call", [call[0], tag]);
    await bypassPair(10, "eth_call", call);
    await bypassPair(1, "eth_getLogs", [
      { ...logs[0], fromBlock: "0xffff0", toBlock: "latest" },
    ]);
    await bypassPair(1, "eth_getLogs", [
      { ...logs[0], fromBlock: "0x7fff0", toBlock: "0x80010" },
    ]);
    for (const toBlock of ["pending", "safe", undefined]) {
      const filter = { fromBlock: "0x100", address: call[0].to };
      if (toBlock) filter.toBlock = toBlock;
      await bypassPair(1, "eth_getLogs", [filter]);
    }
    for (const [data, expected] of [
      ["0xeeee", "RPC request failed"],
      ["0xeee1", "Internal error"],
      ["0xeee2", "RPC request failed"],
    ]) {
      const params = [{ ...call[0], data }, "0x100"];
      for (let i = 0; i < 2; i++) {
        const before = count(1, "eth_call", params);
        const error = await rpc(1, "eth_call", params);
        assert(count(1, "eth_call", params) > before);
        assert.equal(error.body.error?.message, expected);
        if (data !== "0xeeee") assert.equal(error.body.error?.code, -32602);
        assert.notEqual(error.cached, "HIT");
      }
    }
    await bypassPair(
      1,
      "eth_call",
      [{ ...call[0], data: "0xdddd" }, "0x100"],
      true
    );
    const historicalError = await rpc(1, "eth_call", [
      { ...call[0], data: "0xaaaa" },
      "0x100",
    ]);
    assert.equal(
      historicalError.body.error.message,
      "historical state is not available"
    );
    const revert = await rpc(1, "eth_estimateGas", [call[0], "0x100"]);
    assert.equal(revert.body.error.data, "0x08c379a0");
    assert.equal(revert.body.error.message, "RPC request failed");
    await bypassPair(1, "eth_getTransactionReceipt", [`0x${"99".repeat(32)}`]);
    unknownFinality = false;
    docker("restart", erpc);
    base = `http://127.0.0.1:${docker("port", erpc, "4000/tcp").split(":").at(-1)}`;
    await eventually(health, "eRPC restart failed");
    await wait(500);
    const afterRestart = count(1, "eth_call", call);
    await eventually(
      async () => (await rpc(1, "eth_call", call)).cached === "HIT",
      "cache did not survive restart"
    );
    assert.equal(count(1, "eth_call", call), afterRestart);
    await cachedPair(1, "eth_call", [call[0], "0x105"]);
    await eventually(
      () => count(10, "eth_getBlockByNumber", ["finalized", false]) > 1,
      "finality recovery did not poll"
    );
    await wait(500);
    await cachedPair(10, "eth_call", call);
    assert.equal(
      docker(
        "exec",
        pg,
        "psql",
        "-U",
        "postgres",
        "-Atc",
        "SELECT count(*) FROM rpc_cache WHERE expires_at IS NOT NULL"
      ),
      "0"
    );
    const expiry = docker(
      "exec",
      pg,
      "psql",
      "-U",
      "postgres",
      "-Atc",
      "SELECT count(*) FROM rpc_cache"
    );
    assert(Number(expiry) > 0);
    console.log(
      `Fixture verified ${expiry} persisted cache rows across restart; no live providers used.`
    );
    const productionChain = 999971;
    process.env[`ENVIO_RPC_URL_${productionChain}`] = `${base}/pv/evm/1`;
    const production = getPublicClient(productionChain);
    const probeStart = Date.now();
    for (const fixture of dependencyCases) {
      let result;
      try {
        result = await readPinnedModuleDependencies(production, {
          kernel: fixture.kernel,
          keycode: "MINTR",
          blockNumber: 256n,
          blockHash: `0x${"ab".repeat(32)}`,
        });
      } catch (error) {
        assert.equal(fixture.success, undefined, fixture.name);
        assert.match(
          error.message,
          /Indexer RPC temporarily unavailable/,
          fixture.name
        );
        result = { status: "unavailable" };
      }
      assert.equal(
        result.status,
        fixture.success ? "success" : "unavailable",
        fixture.name
      );
      if (fixture.success)
        assert.deepEqual(result.policies, [dependentAddress], fixture.name);
    }
    const recoveryParams = [{ ...call[0], data: "0xcafe" }, "0x106"];
    const recoveryCount = count(1, "eth_call", recoveryParams);
    assert.equal(
      await production.request({ method: "eth_call", params: recoveryParams }),
      "0x1234"
    );
    assert.equal(
      count(1, "eth_call", recoveryParams),
      recoveryCount + 2,
      "capacity recovery must retry through the proxy"
    );
    console.log(
      `Production dependency reader passed ${dependencyCases.length} proxy/viem cases and capacity recovery in ${Date.now() - probeStart} ms.`
    );

    const throttleParams = (data) => [{ ...call[0], data }, "0x107"];
    const rawThrottle = throttleParams("0x4291");
    const rawBefore = count(1, "eth_call", rawThrottle);
    assert((await rpc(1, "eth_call", rawThrottle)).body.error);
    assert.equal(count(1, "eth_call", rawThrottle), rawBefore + 1);
    // The failed response was not cached: the identical call reaches the now
    // healthy provider; only its successful result becomes a cache hit.
    await cachedPair(1, "eth_call", rawThrottle);
    for (const data of ["0x4292", "0x4293"]) {
      const params = throttleParams(data);
      const before = count(1, "eth_call", params);
      assert.equal(
        await production.request({ method: "eth_call", params }),
        "0x1234"
      );
      assert.equal(count(1, "eth_call", params), before + 3);
      assert.equal((await rpc(1, "eth_call", params)).cached, "HIT");
      assert.equal(count(1, "eth_call", params), before + 3);
    }
    const exhausted = async (client) => {
      const input = {
        kernel: throttleKernel,
        keycode: "MINTR",
        blockNumber: 256n,
        blockHash: `0x${"ab".repeat(32)}`,
      };
      await assert.rejects(
        readPinnedModuleDependencies(client, input),
        (error) => {
          assert.equal(error.name, "RpcTransientFailure");
          assert.doesNotMatch(
            inspect(error, { depth: 12 }),
            /fixture-url-secret|fixture-query-secret|https?:|Too Many Requests/
          );
          return true;
        }
      );
    };
    const exhaustionStart = admissions.length;
    await exhausted(production);
    assert.equal(
      admissions
        .slice(exhaustionStart)
        .filter((item) => item.method === "eth_call").length,
      6
    );
    console.log(
      "429 fixture: raw proxy rejects once; HTTP/JSON-RPC recovery each takes 3 admissions; dependency exhaustion takes 6 and propagates safely."
    );

    // Stop the unlimited test instance so all counted admissions below belong
    // to one finite aggregate budget, including its background pollers/retries.
    docker("stop", erpc);
    const multiConfig = join(scratch, "erpc.js");
    const source = readFileSync(new URL("./erpc.js", import.meta.url), "utf8");
    assert.equal(source.split("export default {").length, 2);
    writeFileSync(
      multiConfig,
      `${source.replace("export default {", "const config = {")}
const primary = config.projects[0].upstreams[0];
config.projects[0].upstreams = [
  { ...primary, id: "a-primary", routing: { probe: "off" } },
  { ...primary, id: "b-secondary", endpoint: primary.endpoint.replace("/fixture-url-secret", "/secondary/fixture-url-secret"), routing: { probe: "off" } },
];
config.projects[0].networks = [{ architecture: "evm", evm: { chainId: 1 } }];
// Deterministic test ordering, not the production health/latency policy.
config.projects[0].networkDefaults.selectionPolicy = {
  evalFunc: (upstreams) => upstreams.sortBy((upstream) => upstream.id === "a-primary" ? 0 : 1),
};
export default config;
`
    );
    const multi = `${prefix}-multi`;
    docker(
      "run",
      "--pull=never",
      "-d",
      "--name",
      multi,
      "--network",
      prefix,
      "--add-host",
      "host.docker.internal:host-gateway",
      "-p",
      "127.0.0.1::4000",
      "-v",
      `${multiConfig}:/etc/erpc/throttle-test.js:ro`,
      ...env,
      image,
      "/erpc-server",
      "/etc/erpc/throttle-test.js"
    );
    created.push(multi);
    base = `http://127.0.0.1:${docker("port", multi, "4000/tcp").split(":").at(-1)}`;
    await eventually(health, "multi-provider eRPC did not start");
    const failoverParams = throttleParams("0xfade");
    const failoverStart = admissions.length;
    assert.equal(
      (await rpc(1, "eth_call", failoverParams)).body.result,
      "0x1234"
    );
    assert.deepEqual(
      admissions
        .slice(failoverStart)
        .filter((item) => item.key === keyFor([1, "eth_call", failoverParams]))
        .map((item) => item.provider),
      ["primary", "secondary"]
    );
    const multiChain = 999972;
    process.env[`ENVIO_RPC_URL_${multiChain}`] = `${base}/pv/evm/1`;
    const multiStart = admissions.length;
    await exhausted(getPublicClient(multiChain));
    const exhaustedCalls = admissions
      .slice(multiStart)
      .filter((item) => item.method === "eth_call");
    assert.equal(exhaustedCalls.length, 12);
    for (const provider of ["primary", "secondary"])
      assert.equal(
        exhaustedCalls.filter((item) => item.provider === provider).length,
        6
      );
    const revertParams = [{ ...call[0], data: "0xabcd" }];
    const revertStart = admissions.length;
    assert((await rpc(1, "eth_estimateGas", revertParams)).body.error);
    assert.equal(
      admissions
        .slice(revertStart)
        .filter((item) => item.method === "eth_estimateGas").length,
      1
    );
    console.log(
      "Two-provider fixture: one raw request fails over primary→secondary; both throttled yield 6 attempts/provider; EVM revert is not retried."
    );
    docker("stop", multi);
    // Even the minimum supported budget must permit activation over multiple
    // windows, while background pollers also share the cap.
    const releaseLimited = `${prefix}-release-limited`;
    docker(
      "run",
      "--pull=never",
      "-d",
      "--name",
      releaseLimited,
      "--network",
      prefix,
      "--add-host",
      "host.docker.internal:host-gateway",
      "-p",
      "127.0.0.1::4000",
      ...env.map((value) =>
        value === "RPC_CACHE_MAX_RPS=1000" ? "RPC_CACHE_MAX_RPS=1" : value
      ),
      image
    );
    created.push(releaseLimited);
    base = `http://127.0.0.1:${docker("port", releaseLimited, "4000/tcp").split(":").at(-1)}`;
    const limitedProbeStart = admissions.length;
    let limitedProbeStatus = "";
    try {
      await eventually(
        async () => {
          const response = await releaseHealth();
          limitedProbeStatus =
            `${response.status} ${(await response.text()).trim()}`.trim();
          return response.status === 204;
        },
        "release health did not activate under a one-request-per-second budget",
        1425
      );
    } catch (error) {
      throw new Error(
        JSON.stringify({
          lastStatus: limitedProbeStatus,
          probedChains: [...probedChains(limitedProbeStart)],
          initializedChains: [
            ...new Set(
              admissions
                .slice(limitedProbeStart)
                .filter(({ method }) => method === "eth_chainId")
                .map(({ chainId }) => chainId)
            ),
          ],
        }),
        { cause: error }
      );
    }
    assert.deepEqual(probedChains(limitedProbeStart), new Set(ids));
    assert.deepEqual(probeRows(), []);
    console.log(
      "Release health fixture: all nine archive routes pass with shared budget of one request per second."
    );
    docker("stop", releaseLimited);
    const limited = `${prefix}-limited`;
    const budget = 20;
    docker(
      "run",
      "--pull=never",
      "-d",
      "--name",
      limited,
      "--network",
      prefix,
      "--add-host",
      "host.docker.internal:host-gateway",
      "-p",
      "127.0.0.1::4000",
      ...env.map((value) =>
        value === "RPC_CACHE_MAX_RPS=1000"
          ? `RPC_CACHE_MAX_RPS=${budget}`
          : value
      ),
      image
    );
    created.push(limited);
    const originalBase = base;
    base = `http://127.0.0.1:${docker("port", limited, "4000/tcp").split(":").at(-1)}`;
    await eventually(health, "limited eRPC did not start");
    await wait(2500);
    await eventually(
      async () => (await rpc(1, "eth_call", call)).cached === "HIT",
      "limited proxy cannot read persisted cache"
    );
    await wait(1100 - (Date.now() % 1000));
    const admissionStart = admissions.length;
    const burstStart = Date.now();
    const burst = Array.from({ length: 160 }, (_, i) => {
      const address = `0x${(10000 + i).toString(16).padStart(40, "0")}`;
      const chain = [1, 8453, 42161][i % 3];
      const method = [
        "eth_call",
        "eth_getCode",
        "eth_getBalance",
        "eth_getStorageAt",
      ][i % 4];
      const params =
        method === "eth_call"
          ? [{ to: address, data: "0x1234" }, "0x200"]
          : method === "eth_getStorageAt"
            ? [address, "0x0", "0x200"]
            : [address, "0x200"];
      return rpc(chain, method, params);
    });
    await eventually(
      () => admissions.length - admissionStart >= budget,
      "burst did not saturate aggregate budget"
    );
    const hitBefore = count(1, "eth_call", call);
    assert.equal(
      (await rpc(1, "eth_call", call)).cached,
      "HIT",
      "cache hits must precede upstream budgeting"
    );
    assert.equal(count(1, "eth_call", call), hitBefore);
    const burstResults = await Promise.all(burst);
    const perSecond = {};
    for (const admission of admissions.slice(admissionStart))
      perSecond[admission.second] = (perSecond[admission.second] ?? 0) + 1;
    assert(
      Object.values(perSecond).every((total) => total <= budget),
      JSON.stringify({ budget, perSecond })
    );
    assert(
      burstResults.some((result) => result.body.error),
      "overload should return finite capacity errors, not an unbounded queue"
    );
    assert(
      new Set(admissions.slice(admissionStart).map((a) => a.method)).size > 1
    );
    assert(
      new Set(admissions.slice(admissionStart).map((a) => a.chainId)).size > 1
    );
    await wait(1100);
    const recovered = await rpc(1, "eth_getBalance", [
      `0x${"fa".repeat(20)}`,
      "0x201",
    ]);
    assert.equal(
      recovered.body.error,
      undefined,
      "budget must recover in later windows"
    );
    const limitedLogs = dockerLogs(limited);
    assert(
      !limitedLogs.includes("fixture-url-secret") &&
        !limitedLogs.includes("fixture-query-secret")
    );
    console.log(
      `Aggregate mixed-method/chain fixture: ${JSON.stringify({ budget, perSecond, requests: burst.length, capacityErrors: burstResults.filter((result) => result.body.error).length, durationMs: Date.now() - burstStart })}`
    );
    // Docker can reassign an ephemeral host port when a container starts again.
    // Exercise resume even when database-reset checks are disabled.
    docker("start", erpc);
    base = `http://127.0.0.1:${docker("port", erpc, "4000/tcp").split(":").at(-1)}`;
    await eventually(health, "original eRPC did not resume");
    const cacheContents = () =>
      new Map(
        JSON.parse(
          docker(
            "exec",
            pg,
            "psql",
            "-U",
            "postgres",
            "-Atc",
            "SELECT COALESCE(json_agg(json_build_array(partition_key, range_key, value)), '[]'::json) FROM rpc_cache"
          )
        ).map(([partition, range, value]) => [
          JSON.stringify([partition, range]),
          value,
        ])
      );
    const resetBaseline = cacheContents();
    assert(resetBaseline.size > 0);
    console.log(
      `Proxy resume verified; published port changed: ${base !== originalBase}; cache rows after probes: ${resetBaseline.size}.`
    );
    if (!skipReset) {
      const indexerEnv = [
        "-e",
        `DATABASE_URL=postgresql://postgres:fixture@${envioPg}:5432/postgres`,
        "-e",
        "ETHERSCAN_API_KEY=fixture",
        "-e",
        `HASURA_GRAPHQL_ENDPOINT=http://host.docker.internal:${port}/hasura/v1/metadata`,
        "-e",
        "HASURA_GRAPHQL_ADMIN_SECRET=fixture",
      ];
      for (const id of ids)
        indexerEnv.push(
          "-e",
          `ENVIO_RPC_URL_${id}=http://${erpc}:4000/pv/evm/${id}`
        );

      const psql = [
        "-e",
        "PGPASSWORD=fixture",
        envioPg,
        "psql",
        "-X",
        "-w",
        "--host",
        "127.0.0.1",
        "--port",
        "5432",
        "--dbname",
        "postgres",
        "--username",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
      ];
      const sql = (query) => docker("exec", ...psql, "-Atc", query);
      const databaseHash = () =>
        createHash("sha256")
          .update(
            docker(
              "exec",
              envioPg,
              "pg_dump",
              "-U",
              "postgres",
              "-d",
              "postgres",
              "--no-owner",
              "--no-privileges"
            ).replace(/^\\(?:un)?restrict .*$/gm, "")
          )
          .digest("hex");

      await runFile(
        "docker",
        [
          "run",
          "--pull=never",
          "--rm",
          "--network",
          prefix,
          "--add-host",
          "host.docker.internal:host-gateway",
          ...indexerEnv,
          indexerImage,
          "scripts/start-envio.mjs",
          "local",
          "db-migrate",
          "setup",
        ],
        { encoding: "utf8", timeout: 120_000 }
      );
      sql(`
        UPDATE public.envio_info
          SET config = jsonb_set(config::jsonb, '{chainIdMode}', '"fixture-incompatible"')::text;
        CREATE TABLE public.reset_canary (id integer PRIMARY KEY);
        INSERT INTO public.reset_canary VALUES (1);
        CREATE SCHEMA fixture_other;
        CREATE TABLE fixture_other.reset_canary (id integer PRIMARY KEY);
        INSERT INTO fixture_other.reset_canary VALUES (2);
      `);
      const beforeStartup = databaseHash();
      const indexer = `${prefix}-indexer`;
      docker(
        "run",
        "--pull=never",
        "-d",
        "--name",
        indexer,
        "--network",
        prefix,
        "--add-host",
        "host.docker.internal:host-gateway",
        "-p",
        "127.0.0.1::9898",
        ...indexerEnv,
        "-e",
        "PORT=9898",
        indexerImage
      );
      created.push(indexer);
      const indexerState = () =>
        JSON.parse(docker("inspect", indexer, "--format", "{{json .State}}"));
      await eventually(
        () => indexerState().Status === "exited",
        "Native incompatible startup did not exit"
      );
      assert.notEqual(
        indexerState().ExitCode,
        0,
        "Native Envio must exit nonzero"
      );
      assert(
        /The following config changes are incompatible with the existing indexer data:(?:\s|\\n)+- chainIdMode\b/.test(
          dockerLogs(indexer)
        ),
        "Native Envio did not report the expected configuration incompatibility"
      );
      assert.equal(
        databaseHash(),
        beforeStartup,
        "Native incompatible startup changed stored data or reset automatically"
      );
      assert.equal(
        sql("SELECT config::jsonb->>'chainIdMode' FROM public.envio_info"),
        "fixture-incompatible"
      );
      assert.equal(sql("SELECT id FROM public.reset_canary"), "1");

      const resetScript = readFileSync(
        new URL("../../scripts/reset-indexer-schema.sql", import.meta.url)
      );
      const resetSchema = () =>
        execFileSync("docker", ["exec", "-i", ...psql, "--file=-"], {
          input: resetScript,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 120_000,
        });
      const publicSchema = () =>
        sql(`SELECT json_build_array(nspowner::regrole::text, ARRAY(
          SELECT entry::text FROM unnest(nspacl) AS entry
          ORDER BY entry::text COLLATE "C"
        )) FROM pg_namespace WHERE nspname = 'public'`);
      const originalPublicSchema = publicSchema();
      sql("REVOKE USAGE ON SCHEMA public FROM PUBLIC");
      const alteredPublicSchema = publicSchema();
      assert.notEqual(alteredPublicSchema, originalPublicSchema);
      assert.throws(resetSchema, {
        status: 3,
        stderr: /Unsupported owner or ACL on existing public schema/,
      });
      assert.equal(publicSchema(), alteredPublicSchema);
      assert.equal(databaseHash(), beforeStartup);
      console.log(
        "Reset SQL refused an unsupported public schema ACL and preserved the database contents, schema owner and grants."
      );

      sql("GRANT USAGE ON SCHEMA public TO PUBLIC");
      assert.equal(publicSchema(), originalPublicSchema);
      resetSchema();
      assert.equal(publicSchema(), originalPublicSchema);
      assert.equal(sql("SELECT to_regclass('public.envio_info') IS NULL"), "t");
      assert.equal(
        sql("SELECT to_regclass('public.reset_canary') IS NULL"),
        "t"
      );
      assert.equal(sql("SELECT id FROM fixture_other.reset_canary"), "2");
      docker("start", indexer);
      const indexerPort = docker("port", indexer, "9898/tcp").split(":").at(-1);
      const indexerBase = `http://127.0.0.1:${indexerPort}`;
      await eventually(async () => {
        const response = await fetch(`${indexerBase}/metrics`);
        return (
          response.ok &&
          /^hyperindex_synced_to_head [01]$/m.test(await response.text())
        );
      }, "Native indexer metrics were unavailable after ordinary restart");
      assert.equal(
        sql("SELECT to_regclass('public.envio_info') IS NOT NULL"),
        "t"
      );
      assert.equal((await fetch(`${indexerBase}/healthz`)).status, 200);
      for (const route of [
        "/docs",
        "/openapi.json",
        "/llms.txt",
        "/llms-full.txt",
        "/ready",
      ])
        assert.equal(
          (await fetch(`${indexerBase}${route}`)).status,
          404,
          route
        );
      docker("stop", indexer);
      console.log(
        "Native startup refused incompatible storage without changes. The main schema reset and ordinary restart restored Envio health and metrics while keeping ingestion docs private."
      );
      const afterReset = cacheContents();
      for (const [key, value] of resetBaseline) {
        assert(
          afterReset.has(key),
          "Envio reset removed an original cache key"
        );
        assert.deepEqual(
          afterReset.get(key),
          value,
          "Envio reset changed an original cached value"
        );
      }
      console.log(
        `Envio reset preserved all ${resetBaseline.size} original cache keys and values; ${afterReset.size} rows remain after resumed ingestion.`
      );
      assert.equal((await rpc(1, "eth_call", call)).cached, "HIT");
    } else
      console.log(
        "Envio reset checks explicitly skipped; no database reset executed."
      );
    const output = dockerLogs(erpc);
    assert(
      !output.includes("fixture-url-secret") &&
        !output.includes("fixture-query-secret"),
      "upstream URL leaked to logs"
    );
  } catch (error) {
    // Do not print arbitrary runtime logs or environment (may contain URLs).
    if (error.stderr)
      throw new Error(
        `Docker command failed: ${String(error.stderr).slice(-1500)}`
      );
    throw error;
  } finally {
    for (const name of created.reverse()) docker("rm", "-f", "-v", name);
    try {
      docker("network", "rm", prefix);
    } catch {}
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

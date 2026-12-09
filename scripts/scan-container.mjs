import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownedImages, runContainer } from "./container.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const [service, mode] = args;
const unfixed = mode === "--unfixed";
if (
  !ownedImages.includes(service) ||
  (args.length !== 1 && !(args.length === 2 && unfixed))
) {
  console.error("Usage: pnpm run scan:docker -- <service> [--unfixed]");
  process.exit(1);
}
const image = `protocol-visualizer/${service}:local`;
function run(command, parameters, env = process.env) {
  const result = spawnSync(command, parameters, {
    cwd: root,
    stdio: unfixed ? ["ignore", "pipe", "inherit"] : "inherit",
    ...(unfixed && { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }),
    env,
  });
  if (unfixed) process.stdout.write(result.stdout ?? "");
  // Trivy's dedicated findings exit code is not a scanner execution error.
  const advisoryFindings = unfixed && result.status === 2;
  if (
    result.error ||
    result.signal ||
    (result.status !== 0 && !advisoryFindings)
  ) {
    process.exitCode = result.status || 1;
    throw new Error(
      `Command failed: ${command} (${result.error?.code ?? result.signal ?? result.status})`
    );
  }
  if (unfixed && process.env.GITHUB_STEP_SUMMARY) {
    const message = advisoryFindings
      ? "Trivy reported unfixed vulnerabilities. These do not block release."
      : "No unfixed vulnerabilities at the configured severities.";
    const report = result.stdout
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## ${service}: Unfixed vulnerabilities (advisory)\n\n${message}\n\n<pre>${report}</pre>\n`
    );
    if (
      process.env.GITHUB_EVENT_NAME === "pull_request" &&
      process.env.RUNNER_TEMP
    ) {
      const excerpt = advisoryFindings
        ? `\n\n<pre>${report.slice(0, 4000)}</pre>${report.length > 4000 ? "\nReport truncated; see job summary." : ""}`
        : "";
      try {
        writeFileSync(
          path.join(process.env.RUNNER_TEMP, `unfixed-${service}.md`),
          `### ${service}\n\n${message}${excerpt}\n`
        );
      } catch {
        console.warn("Unfixed advisory report unavailable; see job summary.");
      }
    }
    if (advisoryFindings) {
      const warning =
        `${service}:\n${result.stdout.slice(0, 16000)}${result.stdout.length > 16000 ? "\nReport truncated; see job summary." : ""}`
          .replaceAll("%", "%25")
          .replaceAll("\r", "%0D")
          .replaceAll("\n", "%0A");
      console.log(`::warning title=Unfixed image vulnerabilities::${warning}`);
    }
  }
}
try {
  // Owned images must exist locally; Trivy cannot fall back to a registry pull.
  const engine = runContainer([
    "image",
    "inspect",
    image,
    "--format",
    "{{.RepoTags}}",
  ]);
  run(
    "trivy",
    [
      "image",
      "--image-src",
      engine,
      "--format",
      unfixed ? "template" : "table",
      ...(unfixed
        ? [
            "--template",
            '{{range .}}{{range .Vulnerabilities}}{{printf "%s | %s | %s | %s\\n" .VulnerabilityID .Severity .PkgName .InstalledVersion}}{{end}}{{end}}',
          ]
        : []),
      "--cache-dir",
      path.join(root, "node_modules/.cache/container-scan/trivy"),
      "--scanners",
      unfixed ? "vuln" : "vuln,secret",
      ...(unfixed
        ? ["--ignore-unfixed=false", "--ignore-status", "fixed"]
        : ["--image-config-scanners", "secret"]),
      "--severity",
      "MEDIUM,HIGH,CRITICAL",
      "--ignorefile",
      path.join(root, ".trivyignore"),
      "--exit-code",
      unfixed ? "2" : "1",
      image,
    ],
    engine === "docker" && process.env.DOCKER_CONTEXT
      ? { ...process.env, DOCKER_HOST: undefined }
      : process.env
  );
} catch (error) {
  console.error(error.message);
  process.exitCode ||= error.status || 1;
}

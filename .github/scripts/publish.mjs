// Publish orchestration. All git/GitHub access goes through the injected run
// function so regression tests never execute git, access credentials, or network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MANIFEST = ".claude-plugin/plugin.json";
const PR_FIELDS = "number,state,isDraft,isCrossRepository,baseRefName,headRefName,headRefOid,mergeCommit,mergeable,mergeStateStatus,statusCheckRollup";

function versionParts(version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "Invalid release version");
  const parts = version.split(".").map(Number);
  assert.ok(parts.every(Number.isSafeInteger), "Release version exceeds safe integer range");
  return parts;
}

export function bumpVersion(version, bump) {
  const parts = versionParts(version);
  const index = ["major", "minor", "patch"].indexOf(bump);
  assert.ok(index >= 0, `Unknown bump type: ${bump}`);
  parts[index]++;
  parts.fill(0, index + 1);
  const next = parts.join(".");
  versionParts(next);
  return next;
}

function newerThan(version, previous) {
  const a = versionParts(version);
  const b = versionParts(previous);
  const index = a.findIndex((value, i) => value !== b[i]);
  return index >= 0 && a[index] > b[index];
}

export function assertReleaseCommit({ before, after, files, version }) {
  assert.deepEqual(files, [MANIFEST], "Release commit must change only plugin.json");
  assert.equal(after.version, version, "Release branch has the wrong version");
  assert.ok(newerThan(version, before.version), "Release commit must increase the version");
  assert.deepEqual({ ...after, version: before.version }, before, "Release commit must change only the version");
}

export function classicRequiredChecks(branch) {
  assert.ok(branch && typeof branch === "object", "Expected a branch object");
  return branch.protection?.enabled ? branch.protection.required_status_checks ?? null : null;
}

export function requiredCheckNames(rules, protection) {
  assert.ok(Array.isArray(rules), "Expected a branch rules array");
  const names = rules.filter((rule) => rule.type === "required_status_checks")
    .flatMap((rule) => rule.parameters.required_status_checks.map((check) => check.context));
  names.push(...(protection?.contexts ?? []), ...(protection?.checks ?? []).map((check) => check.context));
  assert.ok(names.length > 0 && names.every((name) => typeof name === "string" && name.length > 0),
    "No required checks found; refusing to publish without a CI gate");
  return [...new Set(names)].sort();
}

// Return a wait reason, or null when every required check is SUCCESS and all
// other observed checks are terminal-green. Missing checks are NEVER green.
export function checksPending(checks, required) {
  assert.ok(required.length > 0, "Required checks must not be empty");
  const observed = new Set();
  const pending = [];
  for (const check of checks ?? []) {
    const legacy = check.__typename === "StatusContext";
    const name = legacy ? check.context : check.name;
    const state = legacy ? check.state : check.conclusion;
    observed.add(name);
    if (legacy ? ["PENDING", "EXPECTED", null, undefined, ""].includes(state) : check.status !== "COMPLETED") {
      pending.push(name);
    } else if (state !== "SUCCESS" && (required.includes(name) || !["NEUTRAL", "SKIPPED"].includes(state))) {
      throw new Error(`CI check failed: ${name}: ${state}`);
    }
  }
  const missing = required.filter((name) => !observed.has(name));
  if (missing.length) pending.push(`not registered: ${missing.join(", ")}`);
  return pending.length ? `Waiting for CI: ${pending.join(", ")}` : null;
}

/** Injected runner returns {status, stdout, stderr}; no shell interpolation. */
export async function publish({
  repo, base, bump = "patch", releasePr = "", manifest,
  run, writeManifest, log = console.log,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now, timeoutMs = 30 * 60_000,
}) {
  const command = (bin, args, allowFailure = false) => {
    const result = run(bin, args);
    if (!allowFailure && result.status !== 0) {
      throw new Error(`${bin} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
    }
    return result;
  };
  const git = (...args) => command("git", args).stdout.trim();
  const gh = (...args) => command("gh", [...args, "--repo", repo]).stdout.trim();
  const api = (path, { allow404 = false, args = [] } = {}) => {
    const result = command("gh", ["api", `repos/${repo}/${path}`, ...args], true);
    const data = JSON.parse(result.stdout || "null");
    if (result.status !== 0) {
      if (allow404 && String(data?.status) === "404") return null;
      throw new Error(`GitHub API ${path} failed: ${result.stderr || result.stdout}`);
    }
    return data;
  };
  const view = (number) => JSON.parse(gh("pr", "view", String(number), "--json", PR_FIELDS));
  const assertPr = (pr, branch) => {
    assert.equal(pr.baseRefName, base, "Release PR targets a different base");
    assert.equal(pr.headRefName, branch, "Unexpected release PR branch");
    assert.equal(pr.isCrossRepository, false, "Release PR must belong to this repository");
    assert.ok(["OPEN", "MERGED"].includes(pr.state), "Release PR was closed without merging");
    assert.equal(pr.isDraft, false, "Release PR is a draft");
  };
  const validateHead = (head, version, baseOid) => {
    // The workflow creates exactly one version-only commit on the base. The
    // parent must still belong to the selected base, including on resume.
    git("merge-base", "--is-ancestor", `${head}^`, baseOid);
    assertReleaseCommit({
      before: JSON.parse(git("show", `${head}^:${MANIFEST}`)),
      after: JSON.parse(git("show", `${head}:${MANIFEST}`)),
      files: git("diff", "--name-only", `${head}^`, head).split("\n"),
      version,
    });
  };

  assert.ok(repo && base, "Repository and base branch are required");
  assert.ok(!releasePr || /^[1-9]\d*$/.test(releasePr), "release_pr must be a positive PR number");
  let pr;
  let version;
  if (releasePr) {
    pr = view(releasePr);
    const match = /^release\/v(\d+\.\d+\.\d+)$/.exec(pr.headRefName);
    assert.ok(match, "Not a release/v<version> PR");
    version = match[1];
    versionParts(version);
  } else {
    // Use the workflow checkout, not the moving base, so re-running the same
    // run keeps the same target version even if its PR has already merged.
    version = bumpVersion(manifest.version, bump);
  }
  const branch = `release/v${version}`;
  if (!pr) {
    const matches = JSON.parse(gh("pr", "list", "--state", "all", "--base", base,
      "--head", branch, "--limit", "100", "--json", PR_FIELDS));
    assert.ok(matches.length <= 1, `Multiple PRs found for ${branch}; use release_pr explicitly`);
    [pr] = matches;
  }
  if (pr) assertPr(pr, branch);

  git("fetch", "origin", `refs/heads/${base}`);
  const baseOid = git("rev-parse", "FETCH_HEAD");
  const baseVersion = JSON.parse(git("show", `${baseOid}:${MANIFEST}`)).version;
  if (pr?.state !== "MERGED") {
    assert.ok(newerThan(version, baseVersion), "Release is stale: its version must exceed the current base version");
  }

  if (pr) {
    // Pull refs remain available when a merged PR's branch has been deleted.
    git("fetch", "origin", `refs/pull/${pr.number}/head`);
    assert.equal(git("rev-parse", "FETCH_HEAD"), pr.headRefOid, "Release head changed during preparation; retry");
    validateHead(pr.headRefOid, version, baseOid);
    log(`Reusing ${pr.state.toLowerCase()} release PR #${pr.number} (${version})`);
  } else {
    const existing = git("ls-remote", "--heads", "origin", `refs/heads/${branch}`);
    let head;
    if (existing) {
      git("fetch", "origin", `refs/heads/${branch}`);
      head = git("rev-parse", "FETCH_HEAD");
      validateHead(head, version, baseOid);
      log(`Reusing existing branch ${branch}; no commit or force-push`);
    } else {
      git("checkout", "-b", branch);
      writeManifest({ ...manifest, version });
      git("add", MANIFEST);
      git("commit", "-m", `chore(release): ${version}`);
      head = git("rev-parse", "HEAD");
      validateHead(head, version, baseOid);
      git("push", "origin", `HEAD:refs/heads/${branch}`);
    }
    const url = gh("pr", "create", "--base", base, "--head", branch,
      "--title", `chore(release): ${version}`, "--body", `Automated release bump for v${version}.`);
    const number = /\/pull\/(\d+)$/.exec(url)?.[1];
    assert.ok(number, `Unexpected PR URL: ${url}`);
    pr = view(number);
    assertPr(pr, branch);
    assert.equal(pr.headRefOid, head, "Release head changed while creating PR; retry");
  }

  const expectedHead = pr.headRefOid;
  const deadline = now() + timeoutMs;
  let sha;
  let mergeRequested = false;
  // Both repository/organization rulesets and classic branch protection count.
  // Read classic protection from the branch summary: the dedicated
  // protection/required_status_checks endpoint needs admin access, which the
  // release token deliberately lacks.
  const required = pr.state === "MERGED" ? [] : requiredCheckNames(
    api(`rules/branches/${encodeURIComponent(base)}`),
    classicRequiredChecks(api(`branches/${encodeURIComponent(base)}`)),
  );
  while (now() < deadline) {
    pr = view(pr.number);
    assertPr(pr, branch);
    assert.equal(pr.headRefOid, expectedHead, "Release head changed while waiting; refusing to publish unverified changes");
    if (pr.state === "MERGED") {
      sha = pr.mergeCommit?.oid;
      if (sha) break;
      log("PR merged; waiting for merge commit OID");
    } else if (!mergeRequested) {
      assert.notEqual(pr.mergeable, "CONFLICTING", "Release PR has merge conflicts");
      const pending = checksPending(pr.statusCheckRollup, required);
      if (pending) log(pending);
      else if (pr.mergeable !== "MERGEABLE") log("Waiting for GitHub to compute mergeability");
      else {
        log(`Required CI passed. Merging release PR #${pr.number}`);
        // Preserve the existing admin/review policy, but never bypass our CI
        // gate. Match the checked head so a concurrent push cannot be merged.
        gh("pr", "merge", String(pr.number), "--squash", "--delete-branch", "--admin", "--match-head-commit", expectedHead);
        mergeRequested = true;
      }
    }
    await sleep(15_000);
  }
  assert.ok(sha && /^[0-9a-f]{40}$/.test(sha), "Timed out waiting for release PR/merge commit (30-minute cap)");

  git("fetch", "origin", sha);
  assert.equal(JSON.parse(git("show", `${sha}:${MANIFEST}`)).version, version, "Merge commit has the wrong release version");
  const tag = git("ls-remote", "--tags", "origin", `refs/tags/${version}`);
  if (tag) {
    git("fetch", "origin", `refs/tags/${version}:refs/tags/${version}`);
    assert.equal(git("rev-parse", `refs/tags/${version}^{}`), sha, "Existing release tag points to a different commit; refusing to overwrite it");
    log(`Tag ${version} already points to the merge commit`);
  } else {
    git("tag", "-a", version, "-m", `Release ${version}`, sha);
    git("push", "origin", `refs/tags/${version}`);
  }
  const release = api(`releases/tags/${version}`, { allow404: true });
  if (release) {
    assert.equal(release.draft, false, "Existing release is a draft; publish it explicitly");
    assert.equal(release.prerelease, false, "Existing release is a prerelease; review it explicitly");
    log(`Release ${version} already exists: ${release.html_url}`);
  } else {
    api("releases", { args: ["--method", "POST", "-f", `tag_name=${version}`,
      "-f", `target_commitish=${sha}`, "-f", `name=${version}`, "-F", "generate_release_notes=true"] });
    log(`Published ${version}`);
  }
  return { version, pr: pr.number, sha };
}

// Importing this module is side-effect-free. Only the workflow entrypoint gets
// a real runner; tests inject one and never execute git or gh.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publish({
    repo: process.env.GITHUB_REPOSITORY,
    base: process.env.RELEASE_BASE,
    bump: process.env.BUMP,
    releasePr: process.env.RELEASE_PR,
    manifest: JSON.parse(readFileSync(MANIFEST, "utf8")),
    writeManifest: (manifest) => writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`),
    run: (bin, args) => {
      try {
        return { status: 0, stdout: execFileSync(bin, args, { encoding: "utf8", timeout: 60_000 }), stderr: "" };
      } catch (error) {
        return { status: error.status ?? 1, stdout: error.stdout ?? "", stderr: error.stderr || error.message };
      }
    },
  });
}

// Fully hermetic release-workflow tests: injected commands only, never git/gh.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertReleaseCommit, bumpVersion, checksPending, classicRequiredChecks, publish, requiredCheckNames } from "../.github/scripts/publish.mjs";

const REQUIRED = ["validate", "PR Title Conventional Commits", "Validate Pi package"];
const check = (name, conclusion = "SUCCESS", status = "COMPLETED") => ({ __typename: "CheckRun", name, conclusion, status });
const green = () => REQUIRED.map((name) => check(name));
const rules = [{ type: "required_status_checks", parameters: {
  required_status_checks: REQUIRED.map((context) => ({ context, integration_id: 23 })),
} }];
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGE = "c".repeat(40);
const MANIFEST = ".claude-plugin/plugin.json";
const before = { name: "eds", version: "1.11.0", description: "fixture" };
const after = { ...before, version: "1.12.0" };

function fixture(options = {}) {
  const calls = [];
  const logs = [];
  const writes = [];
  let clock = 0;
  let fetchHead;
  let polling = false;
  const snapshots = [...(options.snapshots ?? [])];
  let pr = { number: 64, state: "OPEN", isDraft: false, isCrossRepository: false,
    baseRefName: "main", headRefName: "release/v1.12.0", headRefOid: HEAD,
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: green(),
    mergeCommit: null, ...options.pr };
  const success = (value = "") => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const notFound = { status: 1, stdout: '{"status":"404"}', stderr: "HTTP 404" };
  const run = (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "git") {
      if (args[0] === "fetch") {
        fetchHead = args[2] === "refs/heads/main" ? BASE : HEAD;
        return success();
      }
      if (args[0] === "rev-parse") {
        return success(args[1] === "FETCH_HEAD" ? fetchHead : args[1] === "HEAD" ? HEAD : options.tagSha ?? MERGE);
      }
      if (args[0] === "merge-base") return options.badParent ? { status: 1, stderr: "not an ancestor" } : success();
      if (args[0] === "show") {
        const values = {
          [`${BASE}:${MANIFEST}`]: { ...before, version: options.baseVersion ?? before.version },
          [`${HEAD}^:${MANIFEST}`]: before,
          [`${HEAD}:${MANIFEST}`]: options.branchManifest ?? after,
          [`${MERGE}:${MANIFEST}`]: options.mergeManifest ?? after,
        };
        assert.ok(args[1] in values, `Unexpected git show: ${args[1]}`);
        return success(values[args[1]]);
      }
      if (args[0] === "diff") return success(options.changedFiles ?? MANIFEST);
      if (args[0] === "ls-remote") {
        return success((args[1] === "--heads" ? options.branchExists : options.tagExists) ? `${HEAD}\t${args[3]}` : "");
      }
      if (["checkout", "add", "commit", "push", "tag"].includes(args[0])) return success();
    }
    if (bin === "gh") {
      if (args[0] === "api") {
        const path = args[1].replace("repos/owner/repo/", "");
        if (path === "rules/branches/main") {
          polling = true;
          return options.rulesError ?? success(options.rules ?? rules);
        }
        if (path === "branches/main") {
          return options.protectionError ?? success({
            name: "main",
            protection: options.protection
              ? { enabled: options.protectionEnabled ?? true, required_status_checks: options.protection }
              : { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } },
          });
        }
        if (path === "releases/tags/1.12.0") return options.releaseError ?? (options.release ? success(options.release) : notFound);
        if (path === "releases" && args.includes("POST")) return success({});
      }
      if (args[0] === "pr") {
        assert.deepEqual(args.slice(-2), ["--repo", "owner/repo"]);
        if (args[1] === "list") return success(options.matches ?? (options.prExists === false ? [] : [pr]));
        if (args[1] === "view") {
          if (polling && snapshots.length) return success({ ...pr, ...snapshots.shift() });
          return success(pr);
        }
        if (args[1] === "create") return success("https://github.example/owner/repo/pull/64");
        if (args[1] === "merge") {
          if (options.mergeError) return { status: 1, stderr: options.mergeError };
          pr = { ...pr, state: "MERGED", mergeCommit: { oid: MERGE } };
          return success();
        }
      }
    }
    assert.fail(`Unexpected command: ${bin} ${args.join(" ")}`);
  };
  return {
    calls, logs, writes,
    start: () => publish({
      repo: "owner/repo", base: "main", bump: "minor", releasePr: options.releasePr,
      manifest: options.manifest ?? before, run,
      writeManifest: (value) => writes.push(value), log: (line) => logs.push(line),
      now: () => clock, sleep: async (ms) => { clock += ms; }, timeoutMs: options.timeoutMs ?? 90_000,
    }),
    count: (bin, verb) => calls.filter((call) => call[0] === bin && call[1] === verb).length,
  };
}

for (const [kind, expected] of [["patch", "1.11.1"], ["minor", "1.12.0"], ["major", "2.0.0"]]) {
  test(`computes a ${kind} bump`, () => assert.equal(bumpVersion("1.11.0", kind), expected));
}
test("rejects invalid versions and bump types", () => {
  for (const version of ["v1.0.0", "01.0.0", "1.0.0-beta", "1.0", "1.0.9007199254740992"]) {
    assert.throws(() => bumpVersion(version, "patch"));
  }
  assert.throws(() => bumpVersion("1.0.0", "bogus"));
});
test("release commit may change only the manifest version", () => {
  assertReleaseCommit({ before, after, files: [MANIFEST], version: "1.12.0" });
  for (const overrides of [
    { files: [MANIFEST, "README.md"] }, { after: { ...after, name: "unexpected" } },
    { version: "1.13.0" }, { after: before, version: before.version },
  ]) assert.throws(() => assertReleaseCommit({ before, after, files: [MANIFEST], version: "1.12.0", ...overrides }));
});
test("collects required names from rulesets and classic branch protection", () => {
  assert.deepEqual(requiredCheckNames(rules, { contexts: ["validate"], checks: [{ context: "legacy" }] }),
    [...REQUIRED, "legacy"].sort());
  assert.throws(() => requiredCheckNames([], null), /No required checks/);
});
test("empty, null, and partially registered check lists are pending", () => {
  for (const checks of [[], null, [check("timer-start")], [check("validate")]]) {
    assert.match(checksPending(checks, REQUIRED), /not registered/);
  }
});
test("queued checks stay pending even if a stale conclusion says success", () => {
  assert.match(checksPending([check("validate", "SUCCESS", "IN_PROGRESS")], ["validate"]), /Waiting/);
});
test("supports legacy statuses and optional neutral/skipped jobs", () => {
  const legacy = { __typename: "StatusContext", context: "legacy", state: "SUCCESS" };
  assert.equal(checksPending([...green(), legacy, check("optional", "SKIPPED"), check("other", "NEUTRAL")], REQUIRED), null);
  assert.equal(checksPending([legacy], ["legacy"]), null);
  assert.match(checksPending([{ ...legacy, state: "PENDING" }], ["legacy"]), /Waiting/);
  assert.throws(() => checksPending([{ ...legacy, state: "ERROR" }], ["legacy"]), /CI check failed/);
});
for (const conclusion of ["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "SKIPPED", "NEUTRAL", "UNKNOWN", null]) {
  test(`required check ${conclusion} is not success`, () => {
    assert.throws(() => checksPending([check("validate", conclusion)], ["validate"]), /CI check failed/);
  });
}

test("waits for missing required checks before merging the exact checked head", async () => {
  const f = fixture({ snapshots: [
    { statusCheckRollup: [] }, { statusCheckRollup: [check("timer-start")] },
    { statusCheckRollup: green().slice(0, 2) },
    { statusCheckRollup: [...green(), check("review", "", "IN_PROGRESS")] },
  ] });
  assert.deepEqual(await f.start(), { version: "1.12.0", pr: 64, sha: MERGE });
  assert.equal(f.logs.filter((line) => line.startsWith("Waiting for CI")).length, 4);
  const merge = f.calls.find((call) => call[0] === "gh" && call[2] === "merge");
  assert.deepEqual(merge.slice(-4), ["--match-head-commit", HEAD, "--repo", "owner/repo"]);
  assert.equal(f.count("git", "commit"), 0);
  assert.equal(f.writes.length, 0);
});
test("a release run with no checks times out without merge/tag/release", async () => {
  const f = fixture({ pr: { statusCheckRollup: [] }, timeoutMs: 30_000 });
  await assert.rejects(f.start(), /Timed out/);
  assert.equal(f.calls.some((call) => call[0] === "gh" && call[2] === "merge"), false);
  assert.equal(f.count("git", "tag"), 0);
  assert.equal(f.calls.some((call) => call.includes("POST")), false);
});
test("waits for unknown mergeability and for a merge OID", async () => {
  const f = fixture({ snapshots: [
    { mergeable: "UNKNOWN" }, { state: "MERGED", mergeCommit: null },
    { state: "MERGED", mergeCommit: { oid: MERGE } },
  ] });
  await f.start();
  assert.ok(f.logs.some((line) => line.includes("mergeability")));
  assert.ok(f.logs.some((line) => line.includes("merge commit OID")));
});
test("fresh publishing writes and pushes just one release commit", async () => {
  const f = fixture({ prExists: false });
  await f.start();
  assert.deepEqual(f.writes, [after]);
  assert.equal(f.count("git", "commit"), 1);
  assert.equal(f.calls.filter((call) => call[0] === "gh" && call[2] === "create").length, 1);
  assert.equal(f.calls.some((call) => call.some((arg) => arg.startsWith("--force"))), false);
});
test("branch pushed before an interruption is reused without a commit or branch push", async () => {
  const f = fixture({ prExists: false, branchExists: true });
  await f.start();
  assert.equal(f.count("git", "commit"), 0);
  assert.equal(f.count("git", "checkout"), 0);
  assert.equal(f.writes.length, 0);
  assert.equal(f.calls.some((call) => call.includes("HEAD:refs/heads/release/v1.12.0")), false);
});
test("same-run retry reuses a merged PR even after the base version advances", async () => {
  const f = fixture({ baseVersion: "1.12.0", pr: { state: "MERGED", mergeCommit: { oid: MERGE } } });
  await f.start();
  assert.equal(f.calls.some((call) => call.includes("refs/pull/64/head")), true);
  assert.equal(f.calls.some((call) => call[0] === "gh" && ["merge", "create"].includes(call[2])), false);
});
test("explicit resume ignores bump and current manifest, reusing an existing tag and release", async () => {
  const f = fixture({ releasePr: "64", manifest: { ...before, version: "2.0.0" }, baseVersion: "2.0.0",
    pr: { state: "MERGED", mergeCommit: { oid: MERGE } }, tagExists: true,
    release: { draft: false, prerelease: false, html_url: "https://example/release" } });
  assert.equal((await f.start()).version, "1.12.0");
  assert.equal(f.count("git", "tag"), 0);
  assert.equal(f.count("git", "push"), 0);
  assert.equal(f.calls.some((call) => call.includes("POST")), false);
});
for (const [name, options, message] of [
  ["closed PR", { pr: { state: "CLOSED" } }, /closed without merging/],
  ["non-release resume PR", { releasePr: "64", pr: { headRefName: "feature/work" } }, /Not a release/],
  ["invalid resume input", { releasePr: "64; echo unsafe" }, /positive PR number/],
  ["wrong base", { pr: { baseRefName: "other" } }, /different base/],
  ["fork PR", { pr: { isCrossRepository: true } }, /this repository/],
  ["draft PR", { pr: { isDraft: true } }, /draft/],
  ["ambiguous PR lookup", { matches: [{}, {}] }, /Multiple PRs/],
  ["stale open release", { baseVersion: "1.13.0" }, /Release is stale/],
  ["unrelated branch parent", { badParent: true }, /not an ancestor/],
  ["wrong branch version", { branchManifest: { ...after, version: "9.0.0" } }, /wrong version/],
  ["extra branch changes", { changedFiles: `${MANIFEST}\nREADME.md` }, /only plugin.json/],
  ["conflict", { pr: { mergeable: "CONFLICTING" } }, /merge conflicts/],
  ["CI failure", { pr: { statusCheckRollup: [check("validate", "FAILURE")] } }, /CI check failed/],
  ["head changed while waiting", { snapshots: [{ headRefOid: "d".repeat(40) }] }, /head changed while waiting/],
  ["missing protection rules", { rules: [] }, /No required checks/],
  ["rules permission error", { rulesError: { status: 1, stdout: '{"status":403}', stderr: "forbidden" } }, /forbidden/],
  ["branch lookup permission error", { protectionError: { status: 1, stdout: '{"status":403}', stderr: "forbidden" } }, /forbidden/],
  ["merge rejection", { mergeError: "rule violation" }, /rule violation/],
]) {
  test(`${name} aborts without tagging or releasing`, async () => {
    const f = fixture(options);
    await assert.rejects(f.start(), message);
    assert.equal(f.count("git", "tag"), 0);
    assert.equal(f.calls.some((call) => call.includes("POST")), false);
  });
}
test("classic protection is read from the branch summary only when enabled", () => {
  const checks = { contexts: ["legacy"], checks: [] };
  assert.equal(classicRequiredChecks({ protection: { enabled: true, required_status_checks: checks } }), checks);
  assert.equal(classicRequiredChecks({ protection: { enabled: false, required_status_checks: checks } }), null);
  assert.equal(classicRequiredChecks({ protected: false }), null);
  assert.throws(() => classicRequiredChecks(null), /branch object/);
});
test("disabled classic protection contributes no required checks", async () => {
  const f = fixture({ protection: { contexts: ["new-required"] }, protectionEnabled: false });
  await f.start();
  assert.equal(f.logs.some((line) => line.includes("new-required")), false);
  assert.equal(f.calls.some((call) => call.join(" ").includes("protection/required_status_checks")), false);
});
test("future required checks discovered from rules also block merging", async () => {
  const f = fixture({ protection: { contexts: ["new-required"] }, timeoutMs: 30_000 });
  await assert.rejects(f.start(), /Timed out/);
  assert.ok(f.logs.some((line) => line.includes("new-required")));
});
test("resuming after tag push creates only the missing GitHub Release", async () => {
  const f = fixture({ releasePr: "64", pr: { state: "MERGED", mergeCommit: { oid: MERGE } }, tagExists: true });
  await f.start();
  assert.equal(f.count("git", "tag"), 0);
  assert.equal(f.count("git", "push"), 0);
  assert.equal(f.calls.filter((call) => call.includes("POST")).length, 1);
});
test("merged PR with no merge OID times out instead of tagging an empty target", async () => {
  const f = fixture({ pr: { state: "MERGED", mergeCommit: null }, timeoutMs: 30_000 });
  await assert.rejects(f.start(), /Timed out/);
  assert.equal(f.count("git", "tag"), 0);
});
for (const state of [{ draft: true, prerelease: false }, { draft: false, prerelease: true }]) {
  test(`existing ${state.draft ? "draft" : "prerelease"} requires manual review`, async () => {
    const f = fixture({ tagExists: true, release: state });
    await assert.rejects(f.start(), /explicitly/);
    assert.equal(f.calls.some((call) => call.includes("POST")), false);
  });
}
test("a mismatched existing tag is never overwritten", async () => {
  const f = fixture({ tagExists: true, tagSha: HEAD });
  await assert.rejects(f.start(), /different commit/);
  assert.equal(f.count("git", "push"), 0);
  assert.equal(f.count("git", "tag"), 0);
  assert.equal(f.calls.some((call) => call.includes("POST")), false);
});
test("wrong merge version prevents tagging", async () => {
  const f = fixture({ mergeManifest: before });
  await assert.rejects(f.start(), /wrong release version/);
  assert.equal(f.count("git", "tag"), 0);
});
test("a release API error is not mistaken for an absent release", async () => {
  const f = fixture({ releaseError: { status: 1, stdout: '{"status":403}', stderr: "forbidden" } });
  await assert.rejects(f.start(), /forbidden/);
  assert.equal(f.calls.some((call) => call.includes("POST")), false);
});
test("workflow delegates to the tested helper and exposes explicit resume", () => {
  const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  assert.match(workflow, /release_pr:/);
  assert.match(workflow, /RELEASE_PR: \$\{\{ inputs.release_pr \}\}/);
  assert.match(workflow, /run: node \.github\/scripts\/publish\.mjs/);
  assert.match(workflow, /GH_TOKEN: \$\{\{ secrets.GH_PAT \}\}/);
  assert.doesNotMatch(workflow, /Empty array|gh pr merge|git push .*--force/);
});

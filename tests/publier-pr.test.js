const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const script = path.join(__dirname, "../.github/scripts/publier-pr.js");

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

function creerDepot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "publier-pr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const bin = path.join(root, "bin");
  fs.mkdirSync(work);
  fs.mkdirSync(bin);
  git(root, ["init", "--bare", remote]);
  git(root, ["init", "-b", "main", work]);
  git(work, ["config", "user.name", "Test"]);
  git(work, ["config", "user.email", "test@example.invalid"]);
  fs.writeFileSync(path.join(work, "position.json"), "0\n");
  git(work, ["add", "position.json"]);
  git(work, ["commit", "-m", "Base"]);
  git(work, ["remote", "add", "origin", remote]);
  git(work, ["push", "-u", "origin", "main"]);

  const fakeGh = path.join(bin, "gh");
  fs.writeFileSync(fakeGh, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = process.env.FAKE_GH_STATE;
const logPath = process.env.FAKE_GH_LOG;
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { next: 1, prs: [] };
function option(nom) { return args[args.indexOf(nom) + 1]; }
if (args[0] === "pr" && args[1] === "list") {
  const prs = state.prs.filter((pr) => pr.head === option("--head") && pr.state === "open");
  console.log(JSON.stringify(prs.map((pr) => ({ number: pr.number, url: pr.url }))));
} else if (args[0] === "pr" && args[1] === "create") {
  const number = state.next++;
  const url = "https://github.test/owner/repo/pull/" + number;
  state.prs.push({ number, url, head: option("--head"), state: "open" });
  fs.writeFileSync(statePath, JSON.stringify(state));
  console.log(url);
} else if (args[0] === "pr" && args[1] === "merge" && (process.env.FAKE_GH_MERGE_FAIL === "true" || (process.env.FAKE_GH_DIRECT_MERGE_FAIL === "true" && !args.includes("--auto")))) {
  console.error("merge refused");
  process.exit(1);
}
`);
  fs.chmodSync(fakeGh, 0o755);

  return {
    root,
    work,
    remote,
    log: path.join(root, "gh.log"),
    state: path.join(root, "gh-state.json"),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_GH_LOG: path.join(root, "gh.log"),
      FAKE_GH_STATE: path.join(root, "gh-state.json"),
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_SERVER_URL: "https://github.test",
      BRANCHE_PR: "automation/ais",
      TITRE_PR: "Position AIS automatique",
      MESSAGE_COMMIT: "Position AIS",
      AUTO_MERGE: "true",
    },
  };
}

function publier(depot, runId) {
  return spawnSync(process.execPath, [script], {
    cwd: depot.work,
    encoding: "utf8",
    env: { ...depot.env, GITHUB_RUN_ID: runId },
  });
}

function appelsGh(depot) {
  if (!fs.existsSync(depot.log)) return [];
  return fs.readFileSync(depot.log, "utf8").trim().split("\n").filter(Boolean).map((ligne) => JSON.parse(ligne));
}

test("crée puis réutilise une PR avec des pushs fast-forward", (t) => {
  const depot = creerDepot(t);
  const base = git(depot.work, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(depot.work, "position.json"), "1\n");
  git(depot.work, ["add", "position.json"]);
  const premier = publier(depot, "run-1");
  assert.equal(premier.status, 0, premier.stderr || premier.stdout);
  assert.match(premier.stdout, /PR #1/);

  git(depot.work, ["reset", "--hard", base]);
  fs.writeFileSync(path.join(depot.work, "position.json"), "2\n");
  git(depot.work, ["add", "position.json"]);
  const second = publier(depot, "run-2");
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.match(second.stdout, /PR #1/);

  const appels = appelsGh(depot);
  assert.equal(appels.filter((args) => args[1] === "create").length, 1);
  assert.equal(appels.filter((args) => args[1] === "edit").length, 1);
  const merges = appels.filter((args) => args[1] === "merge");
  assert.equal(merges.length, 2);
  assert.ok(merges.every((args) => !args.includes("--auto")));
  assert.match(premier.stdout, /PR #1 fusionnée dans main/);
  assert.match(second.stdout, /PR #1 fusionnée dans main/);

  git(depot.work, ["fetch", "origin", "automation/ais"]);
  const tip = git(depot.work, ["rev-parse", "FETCH_HEAD"]);
  const commit = git(depot.work, ["cat-file", "-p", tip]);
  assert.equal((commit.match(/^parent /gm) || []).length, 2);
  assert.equal(git(depot.work, ["show", `${tip}:position.json`]), "2");
});

test("demande l’auto-merge si le merge immédiat est refusé", (t) => {
  const depot = creerDepot(t);
  depot.env.FAKE_GH_DIRECT_MERGE_FAIL = "true";
  fs.writeFileSync(path.join(depot.work, "position.json"), "1\n");
  git(depot.work, ["add", "position.json"]);
  const result = publier(depot, "run-repli-auto");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /merge immédiat refusé, auto-merge demandé/);

  const merges = appelsGh(depot).filter((args) => args[1] === "merge");
  assert.equal(merges.length, 2);
  assert.equal(merges[0].includes("--auto"), false);
  assert.equal(merges[1].includes("--auto"), true);
});

test("ne crée ni commit ni PR sans changement", (t) => {
  const depot = creerDepot(t);
  const base = git(depot.work, ["rev-parse", "HEAD"]);
  const result = publier(depot, "run-sans-changement");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Pas de changement/);
  assert.equal(git(depot.work, ["rev-parse", "HEAD"]), base);
  assert.equal(appelsGh(depot).length, 0);
  assert.equal(git(depot.work, ["ls-remote", "--heads", "origin", "automation/ais"]), "");
});

test("laisse la PR ouverte si le merge automatique est refusé", (t) => {
  const depot = creerDepot(t);
  depot.env.FAKE_GH_MERGE_FAIL = "true";
  fs.writeFileSync(path.join(depot.work, "position.json"), "1\n");
  git(depot.work, ["add", "position.json"]);
  const result = publier(depot, "run-sans-merge");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /::warning::PR #1 publiée, mais le merge automatique a été refusé/);
  const merges = appelsGh(depot).filter((args) => args[1] === "merge");
  assert.equal(merges.length, 2);
  assert.equal(merges[1].includes("--auto"), true);
  const state = JSON.parse(fs.readFileSync(depot.state, "utf8"));
  assert.equal(state.prs[0].state, "open");
});

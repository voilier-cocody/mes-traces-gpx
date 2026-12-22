#!/usr/bin/env node

const { spawnSync } = require("node:child_process");

const branche = process.env.BRANCHE_PR;
const repository = process.env.GITHUB_REPOSITORY;
const titre = process.env.TITRE_PR;
const base = process.env.BASE_BRANCH || "main";
const messageCommit = process.env.MESSAGE_COMMIT || "Données automatiques";
const autoMerge = process.env.AUTO_MERGE === "true";

function executer(commande, args, autoriserEchec = false) {
  const result = spawnSync(commande, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (!autoriserEchec && result.status !== 0) {
    throw new Error(`${commande} ${args.join(" ")} a échoué (${result.status})\n${result.stdout || ""}${result.stderr || ""}`);
  }
  return result;
}

function git(args, autoriserEchec = false) {
  return executer("git", args, autoriserEchec);
}

function gh(args, autoriserEchec = false) {
  return executer("gh", args, autoriserEchec);
}

function sortie(result) {
  return result.stdout.trim();
}

function listerPr() {
  const result = gh([
    "pr", "list",
    "--repo", repository,
    "--state", "open",
    "--head", branche,
    "--json", "number,url",
  ]);
  return JSON.parse(sortie(result) || "[]")[0];
}

function corpsPr() {
  const runId = process.env.GITHUB_RUN_ID;
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const runUrl = runId ? `${server}/${repository}/actions/runs/${runId}` : null;
  return [
    "## Données générées automatiquement",
    "",
    `- Branche : \`${branche}\``,
    runUrl ? `- Run : [${runId}](${runUrl})` : null,
    "",
    "Cette PR est créée et mise à jour par GitHub Actions. Les changements manuels y seront remplacés par le prochain run.",
  ].filter((ligne) => ligne !== null).join("\n");
}

function main() {
  if (!branche || !repository || !titre) {
    throw new Error("BRANCHE_PR, GITHUB_REPOSITORY et TITRE_PR sont requis");
  }

  git(["config", "user.name", process.env.BOT_NAME || "automation-bot"]);
  git(["config", "user.email", process.env.BOT_EMAIL || "actions@github.com"]);

  const diff = git(["diff", "--cached", "--quiet"], true);
  if (diff.status === 0) {
    console.log("Pas de changement");
    return;
  }
  if (diff.status !== 1) {
    throw new Error(`git diff --cached --quiet a échoué (${diff.status})\n${diff.stderr || ""}`);
  }

  const horodatage = new Date().toISOString();
  git(["commit", "-m", `${messageCommit} ${horodatage}`]);
  const commitLocal = sortie(git(["rev-parse", "HEAD"]));
  const fetch = git(["fetch", "origin", branche], true);
  const commitDistant = fetch.status === 0 ? sortie(git(["rev-parse", "FETCH_HEAD"])) : null;
  let commitPublication = commitLocal;

  if (commitDistant && commitDistant !== commitLocal) {
    const ancetre = git(["merge-base", "--is-ancestor", commitDistant, commitLocal], true);
    if (ancetre.status !== 0 && ancetre.status !== 1) {
      throw new Error(`git merge-base a échoué (${ancetre.status})\n${ancetre.stderr || ""}`);
    }
    if (ancetre.status === 1) {
      const arbre = sortie(git(["rev-parse", `${commitLocal}^{tree}`]));
      commitPublication = sortie(git([
        "commit-tree", arbre,
        "-p", commitDistant,
        "-p", commitLocal,
        "-m", `Fusion ${branche} ${horodatage}`,
      ]));
    }
  }

  git(["push", "origin", `${commitPublication}:refs/heads/${branche}`]);

  let pr = listerPr();
  const corps = corpsPr();
  if (pr) {
    gh(["pr", "edit", String(pr.number), "--repo", repository, "--body", corps]);
  } else {
    const creation = sortie(gh([
      "pr", "create",
      "--repo", repository,
      "--base", base,
      "--head", branche,
      "--title", titre,
      "--body", corps,
    ]));
    const correspondance = creation.match(/https:\/\/[^\s]+\/pull\/(\d+)/);
    pr = {
      number: correspondance ? correspondance[1] : null,
      url: correspondance ? correspondance[0] : creation,
    };
    if (!pr.number) pr = listerPr();
  }

  if (!pr || !pr.number) {
    throw new Error(`Impossible de récupérer la PR de la branche ${branche}`);
  }

  if (autoMerge) {
    const fusion = gh(["pr", "merge", String(pr.number), "--repo", repository, "--merge"], true);
    if (fusion.status === 0) {
      console.log(`PR #${pr.number} fusionnée dans ${base}`);
    } else {
      const detailDirect = (fusion.stderr || fusion.stdout || "merge immédiat refusé").trim();
      const auto = gh(["pr", "merge", String(pr.number), "--repo", repository, "--auto", "--merge"], true);
      if (auto.status !== 0) {
        const detailAuto = (auto.stderr || auto.stdout || "auto-merge refusé").trim();
        console.log(`::warning::PR #${pr.number} publiée, mais le merge automatique a été refusé : ${detailDirect} ; auto-merge : ${detailAuto}`);
      } else {
        console.log(`::warning::PR #${pr.number} : merge immédiat refusé, auto-merge demandé : ${detailDirect}`);
      }
    }
  }

  console.log(`PR #${pr.number} : ${pr.url}`);
}

try {
  main();
} catch (erreur) {
  console.error(erreur.message);
  process.exitCode = 1;
}

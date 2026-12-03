#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = resolve(repoRoot, ".delegra/patches.json");
const args = new Set(process.argv.slice(2));
const errors = [];
const warnings = [];

function git(gitArgs, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", gitArgs, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const detail = error.stderr?.toString().trim() || error.message;
    throw new Error(`git ${gitArgs.join(" ")} failed: ${detail}`);
  }
}

function gitWithInput(gitArgs, input, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", gitArgs, {
      cwd: repoRoot,
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const detail = error.stderr?.toString().trim() || error.message;
    throw new Error(`git ${gitArgs.join(" ")} failed: ${detail}`);
  }
}

function resolveCommit(ref) {
  return git(["rev-parse", "--verify", `${ref}^{commit}`], { allowFailure: true });
}

function short(commit) {
  return commit.slice(0, 12);
}

function isStableTag(ref) {
  return /^v\d{4}\.\d{3,4}\.\d+$/.test(ref);
}

function isAncestor(ancestor, descendant) {
  try {
    git(["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

function changedPaths(commit) {
  const output = git(["diff-tree", "--no-commit-id", "--name-only", "-r", commit]);
  return output ? output.split("\n").filter(Boolean) : [];
}

function patchId(commit) {
  const diff = git(["show", "--format=", commit]);
  const output = gitWithInput(["patch-id", "--stable"], diff);
  return output.split(/\s+/)[0] || null;
}

function matchesInternalPath(file, prefixes) {
  return prefixes.some((prefix) =>
    prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix || file.startsWith(prefix),
  );
}

let registry;
try {
  registry = JSON.parse(readFileSync(registryPath, "utf8"));
} catch (error) {
  console.error(`Cannot read ${registryPath}: ${error.message}`);
  process.exit(1);
}

const head = resolveCommit("HEAD");
if (!head) {
  console.error("HEAD does not resolve to a commit.");
  process.exit(1);
}

const mirrorBranch = registry.branches?.mirror ?? "master";
const deployBranch = registry.branches?.deploy ?? "deploy";
const localMirror =
  resolveCommit(`refs/heads/${mirrorBranch}`) ??
  resolveCommit(`refs/remotes/origin/${mirrorBranch}`);
const upstreamMirror =
  resolveCommit("refs/remotes/upstream/master") ??
  resolveCommit("refs/remotes/origin/master");

if (!args.has("--skip-mirror-check")) {
  if (!upstreamMirror) {
    warnings.push("No upstream/master or origin/master ref is available; mirror identity was not checked.");
  } else if (!localMirror) {
    warnings.push(`Neither local nor origin ${mirrorBranch} is available; mirror identity was not checked.`);
  } else if (localMirror === upstreamMirror) {
    console.log(`mirror: ${mirrorBranch} == upstream/master (${short(localMirror)})`);
  } else if (isAncestor(localMirror, upstreamMirror)) {
    warnings.push(
      `${mirrorBranch} (${short(localMirror)}) lags behind upstream/master (${short(upstreamMirror)}) with no diverged commits.`,
    );
  } else {
    errors.push(
      `${mirrorBranch} has diverged from upstream/master: local ${short(localMirror)}, upstream ${short(upstreamMirror)}.`,
    );
  }
}

const base = registry.base;
if (!base?.ref || !base?.commit || !base?.kind) {
  errors.push("Registry base must define kind, ref, and commit.");
} else {
  if (base.kind === "stable" && !isStableTag(base.ref)) {
    errors.push(`Registry base marked stable must use a stable release tag: ${base.ref}.`);
  }
  const resolvedBase = resolveCommit(base.kind === "stable" ? `refs/tags/${base.ref}` : base.ref);
  if (!resolvedBase) {
    errors.push(`Registry base ref does not resolve: ${base.ref}.`);
  } else if (resolvedBase !== resolveCommit(base.commit)) {
    errors.push(
      `Registry base commit does not match ${base.ref}: expected ${short(base.commit)}, resolved ${short(resolvedBase)}.`,
    );
  } else if (!isAncestor(resolvedBase, head)) {
    errors.push(`Registry base ${short(resolvedBase)} is not an ancestor of HEAD ${short(head)}.`);
  } else {
    console.log(`base: ${base.ref} (${short(resolvedBase)})`);
  }

  if (base.kind !== "stable") {
    const waiver = base.transitionalWaiver;
    if (!waiver?.reason || !waiver?.expiresOn || !waiver?.replaceWith) {
      errors.push(
        `base.kind is "${base.kind}", not "stable"; a transitionalWaiver with reason, expiresOn, and replaceWith is required.`,
      );
    } else {
      const expiry = new Date(`${waiver.expiresOn}T23:59:59Z`);
      if (Number.isNaN(expiry.getTime())) {
        errors.push(`transitionalWaiver.expiresOn is not a valid date: ${waiver.expiresOn}.`);
      } else if (Date.now() > expiry.getTime()) {
        errors.push(
          `The non-stable base waiver expired on ${waiver.expiresOn}; move deploy to a stable tag.`,
        );
      } else {
        warnings.push(
          `Transitional non-stable base accepted until ${waiver.expiresOn}; replace it with ${waiver.replaceWith}.`,
        );
      }
    }
  }
}

// An older stable tag can underlie a previously accepted upstream canary.
// Keep that layer explicit and time-limited rather than calling its commits
// fork patches or implying that the resulting tree is the stable release.
const upstreamCommits = new Set();
const previousStableBases = registry.previousStableBases ?? [];
if (!Array.isArray(previousStableBases)) {
  errors.push("previousStableBases must be an array.");
}
for (const previous of Array.isArray(previousStableBases) ? previousStableBases : []) {
  if (previous?.kind !== "stable" || typeof previous.ref !== "string" || !isStableTag(previous.ref) ||
      !/^[0-9a-f]{40}$/.test(previous.commit ?? "") || previous.ref === base?.ref ||
      resolveCommit("refs/tags/" + previous.ref) !== previous.commit || !isAncestor(previous.commit, head)) {
    errors.push("A previous stable base must match its upstream stable tag and be contained in HEAD.");
    continue;
  }
  if (base?.commit && resolveCommit(base.commit)) {
    for (const sha of git(["rev-list", "--no-merges", base.commit + ".." + previous.commit]).split("\n").filter(Boolean)) {
      upstreamCommits.add(sha);
    }
  }
  console.log("previous stable base: " + previous.ref + " (" + short(previous.commit) + ")");
}

if (registry.upstreamOverlays !== undefined && !Array.isArray(registry.upstreamOverlays)) {
  errors.push("upstreamOverlays must be an array.");
}
let overlayParent = base?.commit ? resolveCommit(base.commit) : null;
const upstreamHead = resolveCommit("refs/remotes/upstream/master");
for (const overlay of Array.isArray(registry.upstreamOverlays) ? registry.upstreamOverlays : []) {
  const priorErrors = errors.length;
  if (!overlay?.ref || !overlay?.commit || !["stable", "canary"].includes(overlay?.kind)) {
    errors.push("Each upstream overlay must define a stable or canary kind, ref, and commit.");
    continue;
  }
  if (overlay.kind === "stable" && !isStableTag(overlay.ref)) {
    errors.push(`Upstream overlay marked stable must use a stable release tag: ${overlay.ref}.`);
  }
  const commit = resolveCommit(overlay.commit);
  const tagged = resolveCommit(`refs/tags/${overlay.ref}`);
  if (!commit || !tagged || commit !== tagged) {
    errors.push(`Upstream overlay ${overlay.ref}: tag does not match its recorded commit.`);
  } else {
    if (!overlayParent || !isAncestor(overlayParent, commit)) {
      errors.push(`Upstream overlay ${overlay.ref} must descend from the preceding base or overlay.`);
    }
    if (!isAncestor(commit, head)) {
      errors.push(`Upstream overlay ${overlay.ref} is not contained in HEAD.`);
    }
    if (!upstreamHead || !isAncestor(commit, upstreamHead)) {
      errors.push(`Upstream overlay ${overlay.ref} is not contained in upstream/master.`);
    }
  }
  if (overlay.kind !== "stable") {
    const waiver = overlay.transitionalWaiver;
    if (!waiver?.reason || !waiver?.expiresOn || !waiver?.replaceWith) {
      errors.push(`Upstream overlay ${overlay.ref} requires a transitionalWaiver with reason, expiresOn, and replaceWith.`);
    } else {
      const expiry = new Date(`${waiver.expiresOn}T23:59:59Z`);
      if (Number.isNaN(expiry.getTime())) {
        errors.push(`Upstream overlay ${overlay.ref} has an invalid waiver expiry: ${waiver.expiresOn}.`);
      } else if (Date.now() > expiry.getTime()) {
        errors.push(`Upstream overlay ${overlay.ref} waiver expired on ${waiver.expiresOn}.`);
      } else {
        warnings.push(`Upstream overlay ${overlay.ref} is non-stable until ${waiver.expiresOn}; replace it with ${waiver.replaceWith}.`);
      }
    }
  }
  if (errors.length === priorErrors) {
    for (const sha of git(["rev-list", "--no-merges", `${overlayParent}..${commit}`]).split("\n").filter(Boolean)) {
      upstreamCommits.add(sha);
    }
    overlayParent = commit;
    console.log(`upstream overlay: ${overlay.ref} (${short(commit)}, ${overlay.kind})`);
  }
}

const patches = Array.isArray(registry.patches) ? registry.patches : [];
const patchIds = new Set();
const registeredCommits = new Set();
for (const patch of patches) {
  if (!patch.id) {
    errors.push("Every patch must have an id.");
    continue;
  }
  if (patchIds.has(patch.id)) errors.push(`Duplicate patch id: ${patch.id}.`);
  patchIds.add(patch.id);

  if (!["active", "merged-upstream", "absorbed", "retired"].includes(patch.status)) {
    errors.push(`${patch.id}: unsupported status "${patch.status}".`);
  }
  if (!Array.isArray(patch.commits) || patch.commits.length === 0) {
    errors.push(`${patch.id}: commits must be a non-empty array.`);
    continue;
  }
  if (patch.kind === "upstream-pr" && !patch.upstreamPr) {
    errors.push(`${patch.id}: upstream-pr patches must name upstreamPr.`);
  }

  if (patch.upstreamHead || patch.upstreamBase || patch.upstreamCommits) {
    if (!patch.upstreamHead || !patch.upstreamBase || !Array.isArray(patch.upstreamCommits)) {
      errors.push(
        `${patch.id}: upstreamHead, upstreamBase, and upstreamCommits must be provided together.`,
      );
    }
  }
  if (patch.kind === "upstream-pr" && patch.status === "active" && !patch.upstreamHead) {
    errors.push(`${patch.id}: active upstream-pr patches must record the current upstreamHead.`);
  }

  const resolvedCommits = [];
  for (const commit of patch.commits) {
    const resolved = resolveCommit(commit);
    if (!resolved) {
      errors.push(`${patch.id}: commit does not resolve: ${commit}.`);
      continue;
    }
    registeredCommits.add(resolved);
    resolvedCommits.push(resolved);
    if (!isAncestor(resolved, head)) {
      errors.push(`${patch.id}: ${short(resolved)} is not contained in HEAD ${short(head)}.`);
    }
  }

  if (patch.upstreamHead && patch.upstreamBase && Array.isArray(patch.upstreamCommits)) {
    const resolvedUpstreamHead = resolveCommit(patch.upstreamHead);
    const resolvedUpstreamBase = resolveCommit(patch.upstreamBase);
    if (!resolvedUpstreamHead || !resolvedUpstreamBase) {
      warnings.push(
        `${patch.id}: upstream PR commits are not fetched; patch-equivalence was not checked.`,
      );
    } else {
      if (patch.upstreamCommits.at(-1) !== resolvedUpstreamHead) {
        errors.push(`${patch.id}: upstreamHead must be the last upstreamCommits entry.`);
      }
      if (!isAncestor(resolvedUpstreamBase, resolvedUpstreamHead)) {
        errors.push(`${patch.id}: upstreamBase is not an ancestor of upstreamHead.`);
      }
      if (patch.upstreamCommits.length !== resolvedCommits.length) {
        errors.push(`${patch.id}: deploy and upstream commit lists must have equal length.`);
      } else {
        for (let index = 0; index < resolvedCommits.length; index += 1) {
          const deployCommit = resolvedCommits[index];
          const upstreamCommit = resolveCommit(patch.upstreamCommits[index]);
          if (!upstreamCommit) {
            errors.push(`${patch.id}: upstream commit does not resolve: ${patch.upstreamCommits[index]}.`);
            continue;
          }
          const deployPatchId = patchId(deployCommit);
          const upstreamPatchId = patchId(upstreamCommit);
          if (deployPatchId !== upstreamPatchId) {
            errors.push(
              `${patch.id}: patch mismatch at position ${index + 1}: deploy ${short(deployCommit)} (${deployPatchId}) vs upstream ${short(upstreamCommit)} (${upstreamPatchId}).`,
            );
          }
        }
      }
    }
  }

  if (patch.status === "active" && base?.commit && resolvedCommits.length > 0) {
    const baseCommit = resolveCommit(base.commit);
    if (baseCommit && resolvedCommits.every((commit) => isAncestor(commit, baseCommit))) {
      errors.push(
        `${patch.id}: all commits are already contained in the base; mark the patch absorbed or retired.`,
      );
    }
  }

  if (patch.status === "active") {
    console.log(`patch: ${patch.id} (${patch.kind}, ${patch.commits.length} commit(s))`);
  }
}

if (registry.currentDeployment) {
  const deployment = registry.currentDeployment;
  if (!deployment.tag || !deployment.commit || !Array.isArray(deployment.patches)) {
    errors.push("currentDeployment must define tag, commit, and patches.");
  } else {
    const taggedCommit = resolveCommit(`refs/tags/${deployment.tag}`);
    const deploymentCommit = resolveCommit(deployment.commit);
    if (!taggedCommit) {
      errors.push(`Current deployment tag does not resolve: ${deployment.tag}.`);
    } else if (!deploymentCommit || taggedCommit !== deploymentCommit) {
      errors.push(
        `Current deployment tag ${deployment.tag} does not point to ${short(deployment.commit)}.`,
      );
    } else if (!isAncestor(deploymentCommit, head)) {
      errors.push(`Current deployment ${short(deploymentCommit)} is not contained in deploy.`);
    }
    for (const patchIdValue of deployment.patches) {
      if (!patchIds.has(patchIdValue)) {
        errors.push(`Current deployment references an unknown patch: ${patchIdValue}.`);
      }
    }
  }
}

if (base?.commit) {
  const baseCommit = resolveCommit(base.commit);
  if (baseCommit) {
    const localCommits = git(["rev-list", "--no-merges", `${baseCommit}..HEAD`])
      .split("\n")
      .filter(Boolean);
    const internalPaths = Array.isArray(registry.internalPaths) ? registry.internalPaths : [];
    for (const commit of localCommits) {
      if (registeredCommits.has(commit) || upstreamCommits.has(commit)) continue;
      const files = changedPaths(commit);
      if (files.length > 0 && files.every((file) => matchesInternalPath(file, internalPaths))) {
        continue;
      }
      const subject = git(["show", "-s", "--format=%s", commit]);
      errors.push(
        `Unregistered local commit ${short(commit)} "${subject}". Register it as a patch or keep it within internalPaths.`,
      );
    }
  }
}

const deployRef = resolveCommit(`refs/heads/${deployBranch}`);
if (deployRef && deployRef !== head && args.has("--require-deploy-head")) {
  errors.push(`HEAD ${short(head)} is not the tip of ${deployBranch} (${short(deployRef)}).`);
}

for (const warning of warnings) console.warn(`warning: ${warning}`);
if (errors.length > 0) {
  for (const error of errors) console.error(`error: ${error}`);
  process.exitCode = 1;
} else {
  console.log(`ok: ${patches.filter((patch) => patch.status === "active").length} active patch(es)`);
}

# Delegra fork branch and release workflow

Status: internal fork policy  
Applies to: `hrygo/Delegra`  
Owner: Delegra platform

## 1. Invariants

1. `master` is a read-only mirror of `upstream/master`. It has no local commits.
2. `deploy` is the only branch used for a Delegra installation. It contains
   every active fork-only change and every upstream stable release we have
   accepted.
3. `upstream/master` is a canary line. It is never a deployment input and is
   never merged directly into `deploy`.
4. A deployment runs an immutable `deploy/*` tag, not a moving branch tip.
5. Every code commit on `deploy` is from the recorded upstream stable base, a
   recorded and verified upstream overlay, or a registered fork patch in
   [`.delegra/patches.json`](../.delegra/patches.json).
6. Every registered patch has an owner, a review date, and a condition for
   retirement. A patch with no exit condition is technical debt, not a policy.

These rules separate three concerns that are easy to confuse:

| Concern | Branch or ref |
| --- | --- |
| Upstream identity | `master` |
| Internal integration | `deploy` |
| Upstream contribution | `fix/*` or `codex/*` |
| Release identity | `deploy/*` tag |

## 2. Branch model

| Branch | Created from | Merges into | Purpose |
| --- | --- | --- | --- |
| `master` | `upstream/master` | nowhere | Exact upstream mirror; never deploy |
| `deploy` | an accepted deployment baseline | release tags | Long-lived internal integration and deployment branch |
| `fix/<topic>` or `codex/<topic>` | `master` | upstream `master` through a PR | Upstream contribution |
| `backport/<topic>-<stable>` | `deploy` | `deploy` | Bring an upstream fix into the installation before it reaches stable |
| `local/<topic>` | `deploy` | `deploy` | Fork-only code or configuration that will not be sent upstream |
| `upgrade/<stable-tag>` | `deploy` | `deploy` | Candidate merge of a new upstream stable tag |
| `hotfix/<topic>` | the deployed tag | `deploy` and a new release tag | Urgent correction with a minimal diff |

`deploy` is merge-based and must not be rebased or force-pushed. Merge commits
preserve the reviewed integration point and keep deployed tags reproducible.
Feature branches may be rebased before review; `deploy` itself may not.

## 3. Why these boundaries

### `master` is not a working branch

The fork keeps `master` byte-for-byte identical to `upstream/master` so that:

- upstream comparisons show only real contribution branches;
- explicit mirror updates remain safe and meaningful;
- there is one unambiguous reference for the current upstream canary;
- internal files never leak into an upstream PR.

Use `deploy` as the GitHub default branch after the fork CI bootstrap is approved.
GitHub loads `pull_request_target` workflows from the default branch, so the
fork's trusted review workflow must live there. `master` remains an exact
upstream mirror and never contains fork CI patches.

Never use GitHub's "Sync fork" action against `deploy`. Update `master` through
an explicit fast-forward push instead. The active deploy ruleset must continue
to require pull requests, the `Delegra branch policy` check, and no force pushes
or bypass actors. These controls prevent a direct canary merge into deploy.
New upstream contributions must still branch from `master` and explicitly target
upstream `master`; installation work targets `deploy`.

The one-time default-branch change requires operator approval. It changes the
trusted CI source and default PR target, not the running immutable release.
See [GitHub's workflow source change](https://github.blog/changelog/2025-11-07-actions-pull_request_target-and-environment-branch-protections-changes/).

### `deploy` accepts only stable upstream releases

The upstream canary line contains unreviewed, rapidly changing work. A stable
tag is the reviewable unit that Delegra accepts. Do not use
`canary/*`, `nightly/*`, `candidate/release-*`, or `upstream/master` as an
upgrade base.

Delegra's integration base is recorded in .delegra/patches.json.
The previousStableBases list identifies official releases already accepted into
deploy. Release-only commits on a prior tag remain part of the merge history. A transitional
overlay requires a time-limited waiver in `.delegra/patches.json`. The branch
policy verifies the overlay's tag and its ancestry in `upstream/master` and
`deploy`, and requires registration of fork commits. Retire an overlay when
the stable tag contains it or an independently verified equivalent.

### Trusted PR CI

The fork calls immutable snapshots of the upstream PR workflow and its routing
workflow. The routing snapshot loads planner inputs from an accepted upstream
commit or a stable tag's upstream ancestor with identical planner inputs.
The candidate task matrix must match the pinned source.
The consistency check verifies both snapshot commits, the upstream ancestry
and the permitted differences from the upstream workflows. Refresh the routing
snapshot, its caller, and their pins together when accepting a new source.

The trusted PR review verifies changes to managed lockfiles and the reporting
lock proof for same-repository `upgrade/<stable-tag>` PRs to `deploy`. The PR
head must contain the commit of a published stable Paperclip release. Each
changed lockfile and proof file must match the blob at that release commit.

## 4. Normal workflows

### 4.1 Refresh the upstream mirror

Run this on a schedule and before creating a contribution branch:

```sh
git fetch upstream --prune --tags
git switch master
git merge --ff-only upstream/master
git push origin master
```

`master` must never receive a merge commit, a local edit, or a force push
unless upstream itself rewrote history. Record the resulting SHA in the
mirror-update log or release ticket when the mirror is part of a release.

### 4.2 Contribute a fix upstream

Start from the canary mirror, not from `deploy`:

```sh
git switch master
git merge --ff-only upstream/master
git switch -c fix/<topic>
# implement, test, commit
git push -u origin fix/<topic>
```

Open the pull request against `paperclipai/paperclip:master`. Keep the branch
free of `.delegra/`, `doc/DELEGRA-*`, deployment configuration, company names,
and credentials.

After the PR merges:

1. Delete the contribution branch.
2. If the change is already in the chosen stable base, do nothing.
3. If the installation needs it before the next stable, use the backport flow
   in section 4.4.

### 4.3 Keep an open upstream PR current

When `upstream/master` moves, rebase the PR branch and force-push with a lease:

```sh
git fetch upstream --prune --tags
git switch fix/<topic>
git rebase upstream/master
node_modules/.bin/vitest run <changed-test-files>
git push --force-with-lease origin HEAD:fix/<topic>
```

Force-push is allowed only on a short-lived contribution branch. It is never
allowed on `deploy`.

After the PR head changes, update the matching entry in
`.delegra/patches.json`:

- set `upstreamBase` to the new upstream base;
- set `upstreamHead` to the new PR head;
- list the rebased PR commits in `upstreamCommits`;
- keep `commits` pointing at the deploy-side commits.

The policy check compares each deploy commit with its upstream counterpart by
patch ID. If the patch content is unchanged, no duplicate cherry-pick is
needed. If a patch ID differs, the deploy-side patch is stale and must be
updated.

### 4.4 Backport an upstream fix before stable

```sh
git switch deploy
git pull --ff-only origin deploy
git switch -c backport/<topic>-<stable>
git cherry-pick -x <upstream-commit>...
```

Add or update the patch entry in `.delegra/patches.json` with:

- `kind: "upstream-pr"` or `"upstream-backport"`;
- the upstream PR number;
- the cherry-picked commit SHAs;
- `retireWhen` naming the first stable tag expected to contain it.

Run the policy check and the narrow tests for the changed area, then open a PR
to `deploy`. Merge it as a merge commit; do not squash, because the registry
tracks the original commit identities.

### 4.5 Add a fork-only change

```sh
git switch deploy
git pull --ff-only origin deploy
git switch -c local/<topic>
# implement, test, commit
```

Register the commit with `kind: "fork-only"` in `.delegra/patches.json`,
including the reason it is intentionally not upstreamable. Open a PR to
`deploy`, pass the policy check and relevant tests, and merge with a merge
commit.

Fork-only changes should stay small and isolated. If a change starts to affect
shared upstream behavior, split it into an upstreamable part and a thin
Delegra-specific adapter.

### 4.6 Upgrade to a new upstream stable release

This is the normal production path.

```sh
git fetch upstream --prune --tags
STABLE=v2026.1024.0
git switch deploy
git pull --ff-only origin deploy
git switch -c "upgrade/${STABLE}"
git merge --no-ff "${STABLE}" -m "chore(deploy): absorb upstream ${STABLE}"
```

Resolve conflicts by preserving upstream behavior and then reapplying the
smallest necessary Delegra patch. Do not merge `upstream/master` to resolve a
conflict. Do not copy a canary commit unless it is itself registered as a
backport with an upstream PR.

Before opening the upgrade PR:

1. Update `base.kind`, `base.ref`, `base.commit`, and remove an obsolete
   waiver in `.delegra/patches.json`.
2. For each active patch, check whether the stable base already contains it.
   Mark absorbed patches `absorbed`; do not keep maintaining a duplicate
   implementation. Do not rewrite `deploy` merely to erase absorbed historical
   commits.
3. Fetch the upstream stable tag refs and run the
   [branch-policy check](../.delegra/README.md).
4. Run the repository checks required by `AGENTS.md`:
   `pnpm -r typecheck`, `pnpm test:run`, and `pnpm build`.
5. Run the pilot acceptance procedure in
   [`DELEGRA-OPERATIONS.md`](DELEGRA-OPERATIONS.md) against a staging instance
   before changing the production service.

Open a PR from `upgrade/<stable-tag>` to `deploy`. After it passes, merge it
with a merge commit. The merge commit is the auditable "we accepted this
stable release" boundary.

### 4.7 Hotfix a deployed release

Create the hotfix from the exact deployed tag, not from an arbitrary local
branch:

```sh
git switch -c hotfix/<topic> deploy/<stable-tag>-rN
# minimal fix and focused regression test
```

Open a PR to `deploy`, then create a new release tag from the merged result.
If `deploy` has already advanced, forward-port the fix through the normal
backport or local-patch flow; never move an existing release tag.

## 5. Patch registry lifecycle

`.delegra/patches.json` is the source of truth for deploy-only code. The
policy checker verifies that:

- `master` matches `upstream/master` when both refs are available;
- the recorded base exists, matches its SHA, and is an ancestor of `deploy`;
- every registered patch commit exists and is contained in `deploy`;
- active patches that are already fully contained in the stable base are
  reported as stale;
- non-internal local commits are registered.

Patch status values:

| Status | Meaning | Action |
| --- | --- | --- |
| `active` | Needed by the current deployment | Keep and review |
| `merged-upstream` | Upstream PR merged, stable not yet accepted | Wait for the next stable or keep the backport |
| `absorbed` | Present in the accepted stable base | Remove at the next rebuild |
| `retired` | Intentionally no longer used | Keep the historical record |

Every active patch needs an owner and a `reviewBy` date. Review the inventory
at least monthly and before every stable upgrade.

For an upstream PR, `commits` records the deploy-side patch stack and
`upstreamCommits` records the current PR stack. The policy check requires
the two stacks to have the same length and matching patch IDs. A rebase that
only changes the upstream base is therefore visible and safe; a rebase that
changes behavior fails the check until deploy is updated.

## 6. Release and deployment

A release tag has this form:

```text
deploy/<upstream-stable-tag>-r<N>
```

Examples: `deploy/v2026.1023.0-r1`, `deploy/v2026.1024.0-r2`.

Create the tag only after the `deploy` PR has passed:

```sh
git switch deploy
git pull --ff-only origin deploy
node scripts/check-delegra-branch-policy.mjs
git tag -a "deploy/${STABLE}-r${N}" -m "Delegra release ${STABLE} r${N}"
git push origin "deploy/${STABLE}-r${N}"
```

Deploy the exact tag commit into an isolated release directory. Record:

- the tag and commit;
- the upstream stable base;
- the active patch IDs;
- database backup and migration status;
- the `/api/health` commit and acceptance evidence;
- the rollback tag.

Do not deploy a branch tip. Do not reuse or move a release tag. A source
rollback is not a database rollback; follow the database guidance before any
upgrade that changes schema.

Record the active release in `currentDeployment` in `.delegra/patches.json`.
The policy check verifies that the tag still points to the recorded commit,
that the commit is contained in `deploy`, and that every listed patch exists.

### Release installation packages

Build and acceptance-test installation packages only for `darwin-arm64`,
`linux-arm64`, and `linux-x64`. Do not build, publish, or acceptance-test a
`darwin-x64` installation package, and do not include a `darwin-x64` archive in
`SHA256SUMS`, the GitHub Release, or the verification report.

The upstream Runner release manifest still contains the four daemon targets
required by the upstream assembly contract. That internal manifest does not
authorize a `darwin-x64` installer distribution. Keep the published matrix at
the three platforms above unless this rule is updated. Keep the installer
README, release notes, `SHA256SUMS`, and verification report aligned with this
matrix.

## 7. Branch protection and repository settings

Keep `master` as the GitHub default branch until the operator approves the CI
bootstrap in section 3. After that approved transition, use `deploy` as the
default branch and retain every deploy protection below.

| Setting | `master` | `deploy` |
| --- | --- | --- |
| Force pushes | Disabled | Disabled |
| Deletions | Disabled | Disabled |
| Direct changes | Mirror update only | PR only |
| Merge method | Fast-forward mirror update | Merge commit only |
| Required check | None or mirror provenance | `Delegra branch policy` |
| Reviews | Not applicable | At least one once the team has two maintainers |
| Tag protection | None | Protect `deploy/*` from update and deletion |

The current repository uses classic branch protection for `master` and a
repository ruleset for `deploy`. `master` allows the owner to fast-forward the
mirror but blocks force pushes and deletions. The `deploy` ruleset requires a
Pull Request, the `Delegra branch policy` check, conversation resolution, and a
merge commit; force pushes and deletions are blocked, and there are no bypass
actors.

Protect tags matching `deploy/*` separately. A release tag is immutable: never
move it, delete it, or reuse it for a different commit.

For an incident, temporarily disable the relevant rule and record the decision
in the incident ticket. Restore the rule before the incident is closed.

If the instance has only one maintainer, require the policy check and
conversation resolution, and use the PR as the audit record. Do not disable
the policy check to make an upgrade pass. Code owner review is configured in
`.github/CODEOWNERS` for `.delegra/`, `doc/DELEGRA-*`, and the policy workflow;
enable "Require review from Code Owners" on `deploy`.

## 7.1 Local Git configuration

Apply these settings once per clone:

```sh
git config fetch.prune true
git config remote.origin.prune true
git config remote.upstream.prune true
git config remote.upstream.fetch '+refs/heads/master:refs/remotes/upstream/master'
git config pull.ff only
git config push.default simple
git config remote.pushDefault origin
git config branch.master.pushRemote origin
git config branch.master.mergeOptions --ff-only
git config branch.deploy.rebase false
```

`pull.ff only` makes an accidental `git pull` fail instead of creating an
unreviewed merge. Stable upgrades must use the explicit `git merge --no-ff
<stable-tag>` step in section 4.6.

Verify the remote controls with read-only API calls:

```sh
gh api repos/hrygo/Delegra/branches/master/protection
gh api repos/hrygo/Delegra/rulesets
```

## 8. Cadence and ownership

- **Daily or on demand:** refresh `master` from `upstream/master`.
- **On every upstream stable release:** open an `upgrade/<stable-tag>` PR.
- **On every urgent production defect:** use the hotfix flow and create a new
  release tag.
- **Monthly:** review active patches, owners, review dates, and retirement
  conditions.
- **Before company-wide rollout:** verify branch protection, CI availability,
  rollback, backup restore, and the acceptance journey on a staging instance.

## 9. Integration base and deployment record

The registry's `base` identifies the upstream source accepted by `deploy`.
The `currentDeployment` record identifies the immutable tag last recorded in
the branch. Use the running instance's `/api/health` response and release
receipt to confirm its actual version.

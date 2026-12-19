# Shared PR CI snapshot

`pr-delegra-trusted.yml` snapshots the candidate's `pr-trusted.yml` and calls
the `ci-routing-delegra.yml` snapshot by its fork commit. `pr.yml` also pins
its snapshot to a fork commit. The routing snapshot reads planner inputs from
the accepted upstream source. A stable tag's upstream ancestor can supply
those inputs when every planner input and the routing workflow match the tag.
The consistency job checks the snapshots, their pins, and the candidate task
matrix on each pull request.

To update CI with a deploy upgrade or a deliberate workflow change:

1. Review the new upstream workflow, routing workflow and every referenced
   script and command against the candidate deploy tree. Preserve all gates.
2. Stage and commit the fork routing snapshot with its upstream planner pin.
   Regenerate `pr-delegra-trusted.yml` from `pr-trusted.yml` using that fork
   commit for its nested routing call, then commit the trusted snapshot.
3. Set the `pr.yml` snapshot reference to the trusted snapshot's commit, run
   `node scripts/check-delegra-shared-ci.mjs`, validate both workflow files,
   and register fork-only code commits in `.delegra/patches.json`.
4. Push the complete candidate branch and verify an actual PR run, including
   routing, policy, all applicable test and build gates, and consistency.
   A local snapshot commit cannot be resolved by GitHub before it is pushed.

During a stable adoption, the policy checks both the PR head and the tested
merge. The chosen release must be an ancestor, managed locks and report proof
must match the release, and all published upstream SQL must keep its bytes.
The two Delegra migrations follow the published upstream migrations with
unchanged SQL and timestamps. The test budget check also compares against the
published release, so upstream tests accepted in that release do not look new.
Once deploy contains the tag, its normal lockfile and migration ordering policy
applies. Lock content and migration changes trigger the fork policy and test
matrix.

The fork uses GitHub-hosted runners: the routing workflow selects the upstream
AWS fleet only for `paperclipai/paperclip` and its repository ID. The upstream
runner group only permits its specified trusted workflow ref, so the fork
snapshot must not assume access to that fleet. Keep the routing pin under
review: the consistency check does not prove future routing semantics.

For an existing PR, merge this fix into its base through the normal protected
PR flow, update the PR branch from the new base, and trigger a new
`pull_request` run. Re-running an older run retains its original event SHA;
it does not adopt the new caller workflow. Confirm the new run's displayed
called workflow SHA and all applicable check results before relying on it.

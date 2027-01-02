## Summary
<!-- What changed and why. -->

## Bound Request(s)
<!-- Required by the `issue-binding-and-board-status` skill. Bind every active Request this PR
     satisfies, one line each. Use `Advances #N` for partial delivery (the common case) and
     `Closes #N` / `Fixes #N` / `Resolves #N` only when this PR terminally delivers the issue.
     A PR with no binding fails the `verify-bound-issue` required check. -->
- Advances #

## Contract
<!-- One row per contract item of the bound issue(s): what this PR completes, and what remains
     and where it is tracked. "Remaining: none" only when every row is completed. -->

| Contract item | Completed in this PR | Remaining |
| :--- | :--- | :--- |
|  |  |  |

## Planning and alignment
- [ ] The current unified Planning artifact is reviewed clean and owner-approved.
- [ ] If this is an authorized bootstrap/completion repair, the active Request records that exception and equivalent gates.
- [ ] Implementation is within approved Planning, or every material deviation has an approved scope amendment.
- [ ] Final alignment against the approved Planning artifact will be recorded before merge.

## Board status
<!-- Canonical vocabulary: Backlog / Todo / In Progress / In Review / Draft / Done.
     `Draft` is human-decision gated, not a draft PR. Marking this PR ready moves its bound
     issue to `In Review`; merging a terminal (`Closes`) PR moves it to `Done`. -->
- [ ] Bound issue status matches this PR's state (ready PR = `In Review`; `Draft` only when human-decision gated).
- [ ] Exactly one status label on each bound issue, spelled as declared in `repo.dfconfig`.

## Change classification
<!-- Use the repository taxonomy from repo.dfconfig; do not copy a second fixed area list here.
     The `bug` type label maps to the `fix` Conventional Commit type; other labels are their
     own commit type. -->
- Conventional Commit type: <!-- feat | fix | chore | docs | refactor | test | ci -->
- Scope(s): <!-- repo.dfconfig-declared scope(s) -->

## Documentation impact
- [ ] Canonical documentation was updated where required.
- [ ] Or: `Docs: none (<reason>)` is valid for this diff under the docs-impact check.

## Verification
- [ ] Behavior changes have tests at the owning package/capability boundary.
- [ ] Targeted .dev/tests/checks passed while implementing.
- [ ] All applicable detected/capability-resolved quality actions pass for the current head.
- [ ] Required GitHub checks are green at the exact head SHA being merged, and match branch protection.
- [ ] Screenshots of changed UI surfaces are attached and reviewed, or: no UI change.
- [ ] Release/version impact is stated, or: none.
- [ ] Implementation review/fix is clean.
- [ ] Current-base/stack validity is confirmed.
- [ ] No secret/token/private-key material was added to source, logs, issues, PR text, docs, or web assets.
- [ ] PRD/accepted ADRs were updated only when the product/architecture contract actually changed.

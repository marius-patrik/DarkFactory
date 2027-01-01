# Installing DarkFactory in a consumer repository

This is the canonical install guide. It lives in DarkFactory
(`marius-patrik/DarkFactory`, `.agents/docs/guides/install.md`); consumer
repositories link here and never keep their own copy. It records how an
installation is wired, what must exist before it is enabled, how to verify
it, and how to roll it back. A consumer repository pins a DarkFactory
release and pinned reusable workflows. Nothing in an installation adds a UI
panel to the consumer: execution is GitHub Actions plus the released `df`
command-line tool.

DockFlow (`marius-patrik/DockFlow`) is the worked example throughout:
concrete values below are DockFlow's, and the mechanism is the same for any
consumer with its own values substituted.

## Current DockFlow state

| Item | Value |
|---|---|
| Consumer repository | `marius-patrik/DockFlow` |
| Integration and default branch | `dev` |
| Install pull request | #886, draft until Patrik approves the transition |
| DarkFactory release pin | `v0.292.7` |
| DarkFactory commit pin | `c477012d39d9fcdbb989c269664bb192dcf1ae3e` |
| DockFlow project | GitHub Projects v2 #98, title `DockFlow` |
| Agent automation | Disabled until `AGENT_ENABLED=true` and provider credentials exist |
| Project automation | Disabled until `DF_PROJECT_AUTOMATION_ENABLED=true` and the status mapping below is implemented in DarkFactory |

The install is deliberately staged. Quality detection and PR issue-binding can
run from the pinned workflows. Agent execution and project-status writes stay
off until their credentials and semantics are verified, because enabling them
early would either fail every event or write the wrong project statuses.

## Architecture

```text
GitHub event
  -> .github/workflows/darkfactory.yml          (DockFlow event bridge)
  -> .github/workflows/darkfactory-control.yml  (DockFlow reusable control)
       -> quality: released df ci matrix + one Actions job per detected action
       -> issue-binding: DarkFactory verify-pr-issue.yml
       -> approvals: DarkFactory pr-approval-automerge.yml
       -> agent: DarkFactory agent.yml, gated by AGENT_ENABLED
       -> project: DarkFactory project-automation.yml,
                   gated by DF_PROJECT_AUTOMATION_ENABLED
```

`repo.dfconfig` declares the repository identity, branches, upstream
DarkFactory pin, boards, and DockFlow automation policy.
`.agents/installation.json` is the managed-install receipt: release tag,
commit, archive digest, source branch, and hashes of managed files.

## Prerequisites

- GitHub Actions enabled for DockFlow.
- The bridge and control workflows present on `dev`. GitHub only runs
  `issues`, `schedule`, and some manual-dispatch workflows from the default
  branch, so an install branch alone does not activate those events.
- DockFlow project #98 exists with a single-select `Status` field containing
  at least `Backlog`, `In Progress`, `In Review`, and `Done`, with a matching
  status label on every issue.
- Repository variables set as listed below.
- For project writes and agent work, a GitHub App installation or project
  token with access to DockFlow and user-owned Projects v2.
- For agent work, at least one configured model-provider credential.
- Branch protection and required checks reviewed before approval automerge is
  trusted. Automerge must never be the only evidence that a PR is ready.

## Repository variables

Set variables, never secrets, with `gh variable set`:

| Variable | DockFlow value | Meaning |
|---|---|---|
| `PROJECT_NUMBER` | `98` | Fallback project number for DarkFactory board code |
| `DARKFACTORY_APP_ID` | `4861004` | GitHub App id used to mint installation tokens |
| `AGENT_ENABLED` | `false` initially | Enables DarkFactory agent workflow when `true` |
| `DF_PROJECT_AUTOMATION_ENABLED` | `false` initially | Enables project reconciliation when `true`; `false` gates the project job so no runner is queued |
| `DF_APPROVAL_AUTOMATION_ENABLED` | unset (enabled) | Set `false` to disable approval/automerge; the approvals job is then gated so no runner is queued |
| `AGENT_MODEL_CHAIN` | unset initially | Optional model chain override read by the agent workflow |

Example:

```bash
gh variable set PROJECT_NUMBER --repo marius-patrik/DockFlow --body 98
gh variable set DARKFACTORY_APP_ID --repo marius-patrik/DockFlow --body 4861004
gh variable set AGENT_ENABLED --repo marius-patrik/DockFlow --body false
gh variable set DF_PROJECT_AUTOMATION_ENABLED --repo marius-patrik/DockFlow --body false
```

Disabled automation spawns nothing: GitHub evaluates `on:` triggers without the `vars` context,
so a matching event still creates a run record, but every DarkFactory automation job (agent,
project, approvals, quota-resume) is gated at job-`if` level on its variable above. A gated-off
job queues no runner and calls no reusable workflow; it completes as skipped immediately instead
of starting, checking the switch in a step, and exiting. The agent is opt-in (`true` only);
project and approval automation run when installed unless explicitly set to `false`.

## Secrets

Secret values are never committed and never printed. DockFlow currently has
no DarkFactory agent or project secrets configured; only names are recorded
here.

| Secret | Needed for | Notes |
|---|---|---|
| `DARKFACTORY_APP_PRIVATE_KEY` | App installation tokens for agent, approvals, project automation | Preferred identity; install the App on DockFlow |
| `GH_PROJECT_TOKEN` | User-owned Projects v2 writes when App token cannot write the board | Fine-grained or classic token owned by the project owner, least scope possible |
| `GEMINI_API_KEY`, `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3` | Gemini agent provider | Any subset the configured model chain uses |
| `OPENROUTER_API_KEY`, `OPENROUTER_API_KEY_2` | OpenRouter agent provider | Any subset the configured model chain uses |
| `GROQ_API_KEY` | Groq agent provider | Optional provider |
| `DF_ACCOUNT_OPENAI_CODEX` | Codex account route | Optional, format owned by DarkFactory |
| `DF_ACCOUNT_GROK_SUB` | Grok subscription route | Optional, format owned by DarkFactory |

`GITHUB_TOKEN` is supplied by Actions. The bridge grants it `contents: write`,
`issues: write`, `pull-requests: write`, `actions: write`, and
`repository-projects: write`. Reusable workflows inherit DockFlow secrets only
because the bridge passes `secrets: inherit`.

## Events and execution

| Event | Jobs that can run | Effect |
|---|---|---|
| Push to `dev` | Quality, project reconciliation when enabled | Detect and run quality actions; repair board membership/status |
| PR opened, edited, synchronized, reopened | Quality, issue-binding, project when enabled | Prove checks and bound issue |
| PR ready for review | Quality, issue-binding, project when enabled | Ready means contract complete and exact-head CI green |
| PR converted to draft | Project when enabled | Bound issues return to `In Progress` |
| PR closed | Project when enabled | Terminal status reconciliation |
| Issue opened, labeled, unlabeled, closed, reopened | Agent when enabled, project when enabled | Agent routing and board membership |
| Issue comment created | Agent and approvals when enabled | Commands, approval, possible automerge |
| PR review comment created | Agent when enabled | Review-thread agent work |
| PR review submitted | Approvals | Approval handling and possible automerge |
| Manual dispatch | Quality, project when enabled | Operator-triggered verification/reconciliation |
| Daily schedule 05:43 UTC | Project when enabled | Membership/status self-healing sweep |
| CI or Up to date workflow run completed (PR run) | CI failure comment | Reconcile the one exact-failures comment for that head |

### Quality path

1. Checkout DockFlow at the event ref.
2. Download `df-linux-x64.tar.gz` from the pinned DarkFactory release.
3. Verify the archive SHA256 from the control workflow.
4. Materialize native config: `df ci native-config --write --repo "$GITHUB_WORKSPACE"`.
   Generated config files are not in the repository (see below), so detection
   and quality commands would otherwise read a tree without them.
5. Run `df ci matrix --repo "$GITHUB_WORKSPACE"`.
6. The bridge workflow carries flattened named jobs — `Typecheck`, `Lint`,
   `Format`, and `Test` unless a declared check claims the test kind — because
   branch protection requires exact check names and a reusable workflow only
   reports `<caller> / <called>`. Each named job is a fresh checkout, so it
   installs the pinned `df`, materializes native config, detects the matrix,
   installs the detected ecosystem toolchains and declared system packages,
   then runs `df ci quality --kind <kind>`, which fails closed when that kind
   has no executable actions. A pull-request `edited` run re-evaluates only the
   up-to-date checkbox gate, never the heavy named jobs; drafts report at
   `ready_for_review`.
7. Repository-declared checks (below) run as their own flattened bridge jobs
   under their exact declared names. The governed caller keeps only agent,
   issue-binding and approval automation.

#### Provisioning contract: declared system packages

Detection cannot see operating-system libraries a quality action needs, so the
repository declares them once in `repo.dfconfig`, per ecosystem, under
`repo.environment.setup.<ecosystem>.system_packages`. `df ci matrix` carries
them on every matrix entry of that ecosystem as `systemPackages`, and the
governed workflow installs them with apt before the setup command. Names must
be plain apt package names; anything else is a configuration error and matrix
resolution fails closed rather than interpolating shell text.

DockFlow's declaration (ffmpeg for the node media tests, Tauri's Linux
libraries for the native Rust crate):

```json
"environment": {
  "setup": {
    "node": { "system_packages": ["ffmpeg"] },
    "rust": {
      "system_packages": [
        "libglib2.0-dev",
        "libgtk-3-dev",
        "libwebkit2gtk-4.1-dev",
        "libsoup-3.0-dev",
        "libjavascriptcoregtk-4.1-dev",
        "librsvg2-dev",
        "libayatana-appindicator3-dev",
        "patchelf"
      ]
    }
  }
}
```

Declaring packages does not replace the setup command: a `setup` override
with only `system_packages` keeps the capability-detected setup command.

#### Declared named checks: `repo.environment.checks`

Checks the quality matrix cannot derive — a repository's own verify shards,
dead-code gate, base-ancestry gate — are declared once in `repo.dfconfig`,
keyed by the exact GitHub check name, and the fleet generator derives one
flattened bridge job per entry. Repository specifics (commands, labels,
provisioning) live in that declaration, never in the template; anything the
generator cannot derive exactly is a configuration error.

```json
"environment": {
  "checks": {
    "Verify": {
      "command": "bun .dev/scripts/verify.ts --shard=tests",
      "quality_kinds": ["test"],
      "provisioning": {
        "tools": ["bun"],
        "system_packages": ["ffmpeg"],
        "browsers": ["chromium"],
        "services": { "postgres": { "image": "postgres:16", "ports": ["5432:5432"] } },
        "setup_command": "bun install --frozen-lockfile",
        "env": { "CI": "true" },
        "timeout_minutes": 60,
        "runs_on": "ubuntu-24.04"
      }
    },
    "Dead code": {
      "command": "bun run dead-code",
      "provisioning": { "tools": ["bun"], "setup_command": "bun install --frozen-lockfile" }
    },
    "Up to date with base": {
      "type": "up_to_date",
      "required_checkboxes": ["Contract complete", "Code review complete"]
    }
  }
}
```

- `command` runs after materialization and declared provisioning.
  `quality_kinds` may only claim `test` (typecheck/lint/format_check have
  dedicated named jobs); the claiming job also runs
  `df ci quality --kind test`, and no separate `Test` job is reported. At
  most one check may claim it, and `Typecheck`/`Lint`/`Format`/`Test` cannot
  be redeclared.
- `provisioning` declares what the job needs: `tools`
  (bun/node/python/rust/go/deno/typst/lean/latex), apt `system_packages`,
  Playwright `browsers` (chromium/firefox/webkit, installed with deps),
  GitHub `services` (`image`, optional `env`/`ports`/`options`),
  `setup_command`, `env`, `timeout_minutes`, `runs_on` (label or label list)
  and `working_directory`. `events` may narrow or extend the default
  push/pull_request/workflow_dispatch set with `schedule`; `permissions`
  overrides the default read-only job permissions.
- `type: "up_to_date"` derives the base-ancestry gate: no checkout, the
  compare API must report the head `ahead`/`identical` to the base, and every
  `required_checkboxes` label must be checked in the PR body. It is the one
  job a pull-request `edited` run re-evaluates.

#### PR screenshots: `type: "screenshots"` declared check

UI screenshots are a DarkFactory default, not a repository workflow. A
repository declares one `screenshots` check naming only its capture command
and provisioning; DarkFactory derives everything after capture. The capture
command writes one `<surface>.png` per captured surface into
`$DF_SCREENSHOTS_DIR` (the `df-screenshots` directory in the workspace), plus
one `<surface>-mobile.png` per captured surface at the resolved mobile
viewport (below), plus an optional
`manifest.json` (`{ "surfaces": [{ "id": "shell", "errors": [] }] }`). It
receives `DF_SCREENSHOT_HEAD_SHA`, `DF_SCREENSHOT_BASE_SHA`,
`DF_SCREENSHOT_PR_NUMBER` and `DF_SCREENSHOT_VIEWPORTS`. An empty directory
means the change touched no UI surface and is a successful no-op.

Mobile dimension: every captured surface is also captured at a mobile
viewport. The named default is `mobile` at 390x844 CSS pixels, defined once
in the canonical viewport resolver
(`packages/github/src/ci/screenshot-viewports.mjs`); the generated job
environment, the capture contract and publish/canonical validation all
derive from that one definition. `DF_SCREENSHOT_VIEWPORTS` carries the
resolved viewports as JSON (`{"mobile":{"name":"mobile","width":390,"height":844},"surfaces":{}}`
with no override), and the capture command must write each
`<surface>-mobile.png` at exactly its surface's resolved dimension: the
publisher reads the PNG's actual IHDR dimensions and fails the job closed on
a missing mobile capture or a dimension that is not the resolved one
(including the default dimension when an override was declared). A
repository overrides the dimension per repository with `viewports.mobile`,
and per surface with `viewports.surfaces.<surface>`; `false` disables mobile
capture repository-wide or for that one surface, and a partial dimension
merges over the dimension it overrides. Surface ids must not end in
`-mobile`, which is reserved for the mobile capture file.

```json
"environment": {
  "checks": {
    "UI screenshots": {
      "type": "screenshots",
      "command": "bun .dev/scripts/pr-screenshots.ts --out df-screenshots",
      "canonical_dir": ".dev/screenshots",
      "canonical_issue": 1012,
      "viewports": {
        "mobile": { "width": 430, "height": 932 },
        "surfaces": { "shell": { "width": 412, "height": 915 }, "explorer": false }
      },
      "provisioning": {
        "tools": ["bun"],
        "browsers": ["chromium"],
        "services": { "postgres": { "image": "postgres:17", "ports": ["5432:5432"] } },
        "setup_command": "bun install --frozen-lockfile",
        "timeout_minutes": 25,
        "runs_on": "ubuntu-24.04"
      }
    }
  }
}
```

Derived behaviour, none of it declarable:

- **Pull request job** (`UI screenshots`, non-required evidence, never a
  required check): `contents: read` + `pull-requests: write`. It uploads the
  PNGs as the `ui-screenshots-<pr>` workflow artifact and upserts exactly one
  marker comment on the PR linking the artifact and the check run, with the
  surface table and any manifest errors. It never commits to the PR head, so
  exact-head checks are never reset by screenshots and no CI re-dispatch is
  needed. Draft and `edited` runs skip it; a head that stops touching UI
  updates the existing comment instead of leaving stale evidence (the comment
  table names each capture's viewport and actual dimensions), and a
  non-UI PR with no earlier evidence gets no comment. Fork PRs get the
  artifact; the comment write simply fails there and is named in the job log.
- **Canonical job** (`UI screenshots canonical`, only when `canonical_issue`
  is declared): runs on default-branch landing push or explicit
  `workflow_dispatch`, never on a pull request. It captures again and
  replaces the canonical one-per-surface files in `canonical_dir` (default
  `.dev/screenshots`) in place — captured surfaces only, byte-identical files
  untouched, nothing accumulated — on a dedicated
  `darkfactory/screenshots-<landing-sha>` branch, opening or updating one
  pull request bound `Advances #<canonical_issue>` against the default
  branch. The protected default branch is never committed to directly, and
  `df ci screenshots canonical` refuses pull-request events in code as well
  as in the generated job gate. Without `canonical_issue` there is no
  canonical job; canonical files then change only by an explicit human/agent
  pull request.
- `events`, `permissions`, `quality_kinds` and `required_checkboxes` on a
  `screenshots` declaration are configuration errors: widening any of them is
  how the old commit-back workflow reset PR heads. `viewports` on any other
  check type, and any malformed mobile dimension (non-integer, out of range,
  or landscape), are configuration errors too; the derived
  `DF_SCREENSHOT_VIEWPORTS` job environment wins over provisioning `env`, so
  the declared dimension cannot be widened around the declaration.

The capture command owns starting whatever it screenshots (dev servers,
seeding, sign-in with a test account): DarkFactory derives provisioning
(tools, services, setup command, env) around it, but app startup is a
repository fact. Adopting this replaces a hand-authored screenshots workflow wholesale: delete
the workflow file and, where it was a verbatim `native_files` projection,
delete that declaration too (the inventory include for workflows then needs
no exception, because no tracked workflow file remains). The repository keeps
only its capture command (surface registry and capture logic are repository
facts DarkFactory cannot derive) with its commit-back/posting modes removed.

### CI failure comment path

Exact CI failures are posted on the PR, never left only in the Actions UI.
`.github/workflows/ci-failure-comment.yml` (canonical mechanism:
`.dev/scripts/ci-failure-comment.ts`, unit-tested in
`.dev/tests/unit/ci-failure-comment.test.ts`) fires on `workflow_run`
completed for the `CI` and `Up to date` workflows. For a pull-request run it
reconciles exactly one comment per PR per head SHA, identified by the hidden
marker `<!-- ci-failure-comment head=<sha> -->`, with one delimited section
per workflow. Each failure section names the failed job, the failed step, the
root files and failing tests extracted from the job log, and a bounded log
excerpt around the first error markers, with run and job links.

Rules an install must preserve:

- One comment per head. A rerun or a second workflow updates its own section
  in place; it never posts a duplicate comment or duplicates a section.
  Concurrency is serialized per head SHA so simultaneous completions cannot
  race into duplicates.
- A later success on the same head replaces that workflow's failure section
  with a passed line, so the comment never claims a stale red. A success with
  no existing failure comment posts nothing.
- Cancelled and skipped runs post nothing; they carry no exact failure.
- Push and schedule failures are not PR comments. They stay incident work,
  separate from this path.
- Permissions are `actions: read`, `contents: read`, `pull-requests: write`.
  No secrets are needed; the workflow token is enough.
- `workflow_run` workflows only fire from the default branch (`dev` for
  DockFlow), so the reporter starts reporting after it lands on `dev`, not
  from the PR that introduces it. Verify on the first red PR after landing:
  one comment, exact job/step/files/tests, updated in place on rerun.

DarkFactory installs must reproduce this path (or call the canonical
workflow) so every consumer repository gets exact failures on its PRs.
`report-failure` in DarkFactory covers default-branch incidents only and
explicitly excludes PR runs; it is not a substitute.

### Issue-binding path

Every PR body must bind its work with `Advances #n` for partial delivery or
`Closes #n` for terminal delivery, with a checklist naming completed and
remaining rows. DarkFactory `verify-pr-issue.yml` checks the binding pattern.
It does not prove the checklist is semantically complete; review does.

### Approval path

DarkFactory `pr-approval-automerge.yml` reacts to reviews and issue comments,
mints an App token when available, and runs the pinned approval handler. Treat
approval as a merge signal only when the PR is truly ready: contract complete,
code review complete, UI screenshots reviewed when UI changed, and exact-head
CI green.

### Agent path

DarkFactory `agent.yml` reacts to issues and comments when
`AGENT_ENABLED=true`. It checks out the pinned DarkFactory pipeline, installs
Bun and Nix, resolves provider credentials, and runs the agent harness with
the event context. Draft work is finished in parallel bounded units with
exclusive write scopes; one branch is one related change.

### Project path

DarkFactory `project-automation.yml` checks out DockFlow and the pinned
pipeline, mints an App token when available, installs Bun, and runs
`packages/harness/src/board/main.ts`. It reconciles membership and status for
issues and PRs, including a scheduled sweep.

Required DockFlow mapping:

| Repository state | Bound issue project status |
|---|---|
| Ready PR | `In Review` |
| Draft PR | `In Progress` |
| Open issue with no bound PR | `Backlog` |
| Issue bound to both ready and draft PRs | `In Review` (ready wins) |
| Closed or merged work | Terminal status owned by reconciliation |

Known gap at the pinned DarkFactory commit: its canonical status taxonomy is
`Backlog`, `ToDo`, `In Progress`, `Blocked`, `Done`, `Superseded`, `Dropped`.
It has no `In Review`, has no `Backlog`-for-unbound mapping, and
projects a ready bound PR to `In Progress`. Therefore
`DF_PROJECT_AUTOMATION_ENABLED` stays `false` until DarkFactory implements the
DockFlow mapping or a declared per-repository status vocabulary. Enabling it
before then would overwrite correct statuses.

## DockFlow landing policy

DarkFactory automation must encode the same landing rules DockFlow already
uses:

- Ready means ready to merge: contract complete, code review complete, UI
  screenshots reviewed when UI changed, and CI green on the exact head.
- No stacked PRs for ready work. Collapse finished branches into one book
  branch.
- Rebase PR branches onto `dev`; resolve conflicts in the book.
- Do not run CI between branch merges into the book. Run CI once on the book
  head, fix failures in the book, then merge the green book to `dev`. Read
  exact failures from the per-head CI failure comment on the book PR.
- Close contained PRs and delete contained branches, with exact counts.
- Draft PRs with unfinished work are finished in parallel bounded units.
- Every PR binds correct issues; ready bound issues are `In Review`, draft
  bound issues are `In Progress`, all other open issues are `Backlog`,
  and every issue carries exactly one label matching its project status.

Known gap: DarkFactory has quality, binding, approval, agent, and board
reconciliation pieces, but no book-merge orchestrator that performs the
collapse/conflict/CI-once sequence. That remains DockFlow merge-agent work
until DarkFactory grows that capability.

## Configuration

`repo.dfconfig` is JSON or YAML — every `*.dfconfig` document accepts either
syntax, and nested documents (below) may mix them freely. The fields
DarkFactory reads today are repository identity, upstream pin, and board
declaration. The `automation` block records
DockFlow policy canonically for the transition; fields there are policy
declaration, not proof that the pinned DarkFactory code enforces them yet.

### Native files are materialized from `repo.dfconfig`, not committed

The `*.dfconfig` documents are the one canonical authored configuration: the
root `repo.dfconfig` plus any nested scope documents discovered in the tree
(for example `packages/*/package.dfconfig`), whose declarations are relative
to their directory and inherit shared templates and variables from ancestor
scopes. Declared native files are projections of them that the generator
materializes locally and in CI;
they are **not supposed to be in the repository at all**. The generator adds no
seal/header comment lines to a file: rendering is the exact declared content
only, in every format.

`repo.environment.native_files` maps each repository-relative path to
`{ "format": "json" | "yaml" | "toml" | "text", "content": … }` —
`package.json`, `tsconfig.json`, `Cargo.toml`, `.gitignore`, and the rest —
alongside the older `repo.environment.native_pyproject` and
`docs.native_properdocs` / `docs.native_mkdocs` projections. JSON renders exact
(two-space stringify plus newline, no header, no extra field), YAML renders as
the strict JSON subset, TOML as tables, and text byte-exact.
`comment_prefix`/`comment_suffix` on a text declaration are still accepted so
existing declarations keep working, but they emit nothing.

Declarations are minimal, never verbatim copies of what can be shared,
defaulted or derived:

- `native_file_templates` names shared declarations; a file naming a
  `template` deep-merges its `content` over it (objects merge, arrays and
  scalars replace, `null` deletes). Templates may chain a parent template
  and list mandatory `required_vars`.
- `native_file_vars` declares shared string defaults. `${name}` substitutes
  in template/merged content; `${dir}`, `${parent}` and `${path}` are
  automatic, `$${name}` is the literal escape, and undeclared `${name}`
  stays literal, so shell and `${{ … }}` Actions syntax needs no escaping.
- `native_file_groups` applies one declaration to many files, each `*`
  matching one existing directory:
  `{ "paths": "plugins/*/tsconfig.json", "template": "plugin-tsconfig" }`.
  A `native_files` entry for the same path merges over the group.
- `derive` replaces an empty `{}`/`[]` placeholder at a dotted content path
  with entries derived from the tree beside the file: `files` for package
  `exports` from `src/**`, `dirs` for workspace lists and tsconfig
  `paths`/`references`, with `key`/`value` variable templates
  (`.${subpath}`, `./src/${file}`, `@scope/${dir}`, …).
- A nested `package.dfconfig` states only what differs from the root
  defaults; templates, variables and site metadata inherit from ancestor
  scopes, nearer shadowing farther. Nested documents accept JSON or YAML
  regardless of the root document's syntax. `materialize_only`,
  `native_file_inventory` and `dfconfig_discovery_exclude` (fixture
  documents) stay root-document declarations.

For example, a root YAML document declaring the shared package shape once,
and a per-package YAML document stating only its dependencies:

```yaml
# repo.dfconfig
repo:
  environment:
    materialize_only: true
    native_file_vars: { version: 0.1.0, license: AGPL-3.0-only }
    native_file_templates:
      package:
        format: json
        required_vars: [version, license]
        vars: { scope: '@example' }
        content:
          name: '${scope}/${dir}'
          version: '${version}'
          private: true
          type: module
          license: '${license}'
          exports: {}
      plugin-tsconfig:
        format: json
        content: { extends: ../../tsconfig.app.json, include: [src] }
    native_file_groups:
      - { paths: 'plugins/*/tsconfig.json', template: plugin-tsconfig }
```

```yaml
# packages/*/package.dfconfig — exports derive from src/**, nothing verbatim
repo:
  environment:
    native_files:
      package.json:
        template: package
        derive:
          exports:
            files: src
            extensions: ['.ts', '.tsx']
            exclude: ['**/*.test.*', '**/*.d.ts']
            key: '.${subpath}'
            value: { types: './src/${file}', default: './src/${file}' }
        content:
          dependencies: { zod: 4.6.6 }
```

```json
"environment": {
  "materialize_only": true,
  "native_files": {
    "package.json": { "format": "json", "content": { "name": "example", "private": true } },
    "tsconfig.json": { "format": "json", "content": { "compilerOptions": { "strict": true } } },
    ".gitignore": { "format": "text", "content": "node_modules/\n/package.json\n/tsconfig.json\n" }
  },
  "native_file_inventory": {
    "include": ["**/*.{json,yml,yaml,toml}"],
    "exceptions": { "legacy.json": "vendored fixture, regenerated by its own tool" }
  }
}
```

The materialize-only model, end to end:

- **Gitignore every generated file.** A declared file that is tracked in git
  is a second authored copy competing with `repo.dfconfig`. With
  `"materialize_only": true`, any declared native file tracked in git is a
  blocking `tracked` violation in check mode, and `--write` refuses
  all-or-nothing: remove it from the repo (`git rm --cached <file>`) and
  gitignore it. The `.gitignore` itself can be a declared native file, but it
  must then list itself too — or stay a hand-authored bootstrap exception
  (below) that lists the generated files.
- **Fresh clone:** install the pinned `df`, then generate before building:
  `df ci native-config --write --repo .` (exact CLI:
  `df ci native-config [--repo <path>] [--write]`). Missing declared files
  are generated; untracked differing files are stale materializations and are
  overwritten exact. In CI the control workflow does this after installing
  `df` and before matrix detection, and again in each fresh quality job
  before setup/quality commands read the tree.
- **Tracked differing files are source, never overwritten** (`unmanaged`):
  move the change into `repo.dfconfig`, remove the file from the repo, and
  re-run with `--write`. Outside a git checkout there is no tracking signal,
  so a differing file is refused unless it is an untouched previously sealed
  output, which is `outdated` and rewritten with the old seal lines removed.
- **Bootstrap exceptions stay minimal and committed**, because GitHub and a
  fresh clone need them before any generator can run: the bridge workflow
  (`.github/workflows/darkfactory.yml`), the control workflow
  (`.github/workflows/darkfactory-control.yml`), `repo.dfconfig` itself, the
  installation receipt, and any other GitHub-native committed files GitHub
  reads directly from the repository (for example issue/PR templates or
  workflows that must exist on the default branch to trigger at all). Those
  are not declared in `native_files`; everything else generated is
  materialized and gitignored.

`df ci native-config` reports `in_sync`, `missing`, `outdated`, `modified`,
`unmanaged`, `undeclared` or `tracked` per file, and `df ci matrix` /
`df ci quality` fail on any drift that remains after materialization. Writes
are all-or-nothing: a mixed safe/unsafe set writes nothing, and symlinked
targets or parent directories are never written through. The optional
`native_file_inventory` closes the loop over tracked files: every tracked
file matching an include glob must be declared or named as an exception with
a reason, so a new hand-authored config fails CI as `undeclared` instead of
drifting next to the canonical document. A declaration may carry
`"mode": "100755"` (or `"100644"`) for generated hooks: the executable bit is
applied on write and drift-checked, and the content (shebang included) is
byte-exact.

When updating the pin, update all of these together:

- `repo.dfconfig` upstream ref.
- Control workflow release tag and archive SHA256.
- Reusable workflow refs for agent, issue-binding, approvals, and project.
- `.agents/installation.json` release tag, commit, digest, and file hashes.
- This guide's current-state table.

## Install or update procedure

1. Rebase the install branch onto current `dev`.
2. Confirm the DarkFactory release exists and record its tag, commit, and
   `df-linux-x64.tar.gz` SHA256 from the release assets.
3. Update config, workflows, receipt hashes, and this guide in one change.
4. Set repository variables. Keep agent and project automation disabled.
5. Open or update the draft PR bound `Advances #391` with completed/remaining
   checklist rows.
6. Verify PR checks: issue-binding passes, quality detection runs, and any
   quality failures are understood as DockFlow failures, stale-base failures,
   or DarkFactory detection gaps. Do not call the install ready while red.
7. Patrik reviews the briefing and explicitly approves merging to `dev`.
8. After merge, verify a `dev` push run, a PR run, and manual dispatch.
9. Add App/project credentials, test project automation on a small event,
   verify statuses, then set `DF_PROJECT_AUTOMATION_ENABLED=true`.
10. Add provider credentials, test agent routing on a disposable issue, then
    set `AGENT_ENABLED=true`.

## Verification

Local and GitHub checks:

```bash
gh pr view 886 --repo marius-patrik/DockFlow
gh pr checks 886 --repo marius-patrik/DockFlow
gh variable list --repo marius-patrik/DockFlow
gh secret list --repo marius-patrik/DockFlow
gh run list --repo marius-patrik/DockFlow --workflow "DarkFactory Runtime" --limit 5
```

Verify receipt hashes by recomputing SHA256 for every path in
`.agents/installation.json` `fileHashes` and comparing exact values.
Verify project status by sampling one ready-bound issue, one draft-bound
issue, and one unbound open issue in project #98 after an enabled run.
Verify agent enablement only with a real event that produces the expected
comment, branch, or PR; a green skipped job is not agent verification.

## Rollback

Fastest rollback is disablement, not deletion:

```bash
gh variable set AGENT_ENABLED --repo marius-patrik/DockFlow --body false
gh variable set DF_PROJECT_AUTOMATION_ENABLED --repo marius-patrik/DockFlow --body false
```

Then, if the bridge itself must stop, disable the `DarkFactory Runtime`
workflow in GitHub Actions or revert the install commit on `dev`. Reverting
removes `repo.dfconfig`, `.agents/installation.json`, and both DarkFactory
workflows. Existing issues, PRs, project items, and labels remain; reconcile
project statuses manually after rollback. Revoke or rotate
`DARKFACTORY_APP_PRIVATE_KEY` and `GH_PROJECT_TOKEN` if rollback is due to a
credential incident.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Issue or schedule events do nothing | Workflows not on default branch `dev` | Merge install to `dev`; branch-only workflows do not receive those events |
| Quality jobs fail on many packages | Stale install branch, missing setup, or real DockFlow failures | Rebase onto `dev`, read first failing job log, compare with DockFlow CI on same head |
| A named check (`Typecheck`, `Lint`, `Format`, `Test`, declared) fails with no action log | Detection or materialization failed before the kind ran | Inspect the job's detect/materialize steps |
| Issue-binding fails | Missing `Advances #n` or `Closes #n` | Fix PR body and checklist |
| Agent job skipped | `AGENT_ENABLED` is not `true` | Expected until credentials and routing are verified |
| Agent job fails before model call | Missing provider secret or App key | Check secret names only; add missing credential through GitHub settings |
| Project job skipped | `DF_PROJECT_AUTOMATION_ENABLED` is not `true` | Expected until status mapping gap is fixed |
| Project writes fail | App not installed, token lacks Projects v2 access, wrong `PROJECT_NUMBER` | Verify App installation, token owner/scopes, variable value `98` |
| Statuses overwritten wrongly | Pinned DarkFactory taxonomy gap | Disable project automation immediately and reconcile manually |
| Approval does not merge | PR not ready, checks pending/red, actor not authorised, App token missing | Check exact-head checks, review state, actor association, credentials |
| Receipt hash mismatch | Managed file edited without receipt update | Recompute hashes or rerun DarkFactory install/update |

# Release pull requests

Generated release PRs have `kind: release` and parsed release metadata in `repo_dashboard`
and `/api/repos`. fio detects `release-plz-*`, `release-please--*`, and
`changeset-release/*` branches, and bodies identifying those generators. Ordinary PRs with
release-bearing changes ask for confirmation: a title starting with `release`, `chore: release`,
`chore(release)`, or `publish`; a `release/` or `publish/` branch; the `release` label; or a
changed `CHANGELOG.md`, `CHANGES.md`, `package.json`, `Cargo.toml`, `mix.exs`, `pyproject.toml`,
or `build.zig.zon` at any directory depth. Any edit to a listed manifest currently counts,
since the decision sees changed paths rather than diffs. Ordinary release words in a PR's
description do not count. Explicit `BREAKING CHANGE:` declarations still ask for confirmation.
Issues use the title check only.
`FIO_RELEASE_PRS` accepts a JSON object of per-repo overrides: for example,
`{"owner/repo":{"branches":["ship/"]},"owner/manual":false}` adds a branch prefix for one
repo and disables detection for another. Prefixes augment the known tool patterns.

Releases have their own dashboard section and per-repo groups in Repos and Changes. They
show per-package versions, changelog entries, shipped PRs, CI and semver results, and approved
PRs waiting to merge. Metadata that cannot be fetched is shown as incomplete. A cheap
`check_release` job verifies the bump against commits since each package's previous tag,
changelog coverage of merged PRs, and CI and configured semver checks. Without CI it runs
the repository's checks. Its verdict is tied to both the head and base commits.

Release PRs receive no code review or conflict-fixing job. Failed checks or conflicts need
regeneration by the release tool. Release merges always require confirmation, including on
private repos. The confirmation re-reads the release and refuses a changed head, base, check
state, or pending-work list. Approved PRs must merge first so the release tool can regenerate
the release. Superseded release proposals become stale. After a merge made by fio or discovered in Changes, fio records
that publication is pending, then checks for GitHub releases each minute and notes the
published versions and tags with links when they appear. Pending publication checks survive
a restart.

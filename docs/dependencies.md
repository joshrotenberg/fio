# Dependency pull requests

The watch loop recognizes Dependabot and Renovate by author (`dependabot`, `dependabot[bot]`,
`renovate`, or `renovate[bot]`) or a `dependabot/` or `renovate/` branch. These PRs are never
release-bearing and skip agent review and repair work. Repository CI supplies the check
result; without CI, fio runs the repository's checks against the head as usual. Failing
checks stay on the dependency card with a checks link. Conflicts request a bot rebase once
per head: `@dependabot rebase`, or Renovate's rebase checkbox on the current PR body.

Passing, mergeable updates on private repos merge directly using an allowed method. Public
updates share one card per repo with per-PR Merge and Merge all controls. Merge all enables
GitHub auto-merge when the repo allows it, otherwise it merges each PR directly. Confirmation
covers only the displayed proposals and rechecks their heads, checks, and mergeability.
Major version changes detected from titles, Dependabot package update lines, or Renovate
tables, and explicitly marked major updates, always ask separately. Updates without parsed
version details also ask separately and display the PR title on the card. Workflow and
deployment script changes still ask under the reach rule; upstream release notes do not
trigger that rule.

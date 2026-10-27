/** The same decision snapshot is shown on the dashboard and read by the capo. */
export type ProposalContext = {
  observed_at: number;
  sha: string;
  summary: string;
  facts: string[];
  waiting: string;
  approve: string;
  dismiss: string;
  recommendation: { text: string; choice: "approve" | "dismiss" | null } | null;
  related: { ref: string; title: string; url: string; reason: string }[];
};

/** Also explains older proposals that have not been seen by a tick since the upgrade. */
export function proposalGuidance(action: string, rule: string, reason: string) {
  const verb = proposalTask(action);
  const reasons: Record<string, string> = {
    "public-repo": `This repo is public, so fio asks before it can ${verb}.`,
    unscoped: "Not labelled p1 with a small or medium size, so fio will not start it on its own.",
    release: "This may change a release or include a breaking change, so fio asks first.",
    "release-confirm": "This merges a release PR, so confirmation is always required.",
    "release-check": "An earlier release check failed, so fio asks before checking again.",
    "contributor-issue": "A contributor opened this issue, so fio asks before starting it.",
    "contributor-pr": "This PR is from a contributor, so fio asks before changing or merging it.",
    "self-rules": `This changes how fio decides or deploys, so merging needs confirmation: ${reason}.`,
    reach: "This touches CI, secrets, deployment, or permissions, so fio asks first.",
    "reach-files": `This changes CI or deployment files, so merging needs confirmation: ${reason}.`,
    "large-diff": `This is a large diff (${reason}), so merging needs confirmation.`,
    "failed-before": `${reason.replace("attempt(s)", "attempts")}, so fio asks before trying again.`,
  };
  return {
    waiting: reasons[rule] ?? `Fio is waiting for confirmation: ${reason}.`,
    approve:
      action === "merge_pr"
        ? "Approve merges now, preferring squash or an allowed fallback, then deletes the branch."
        : action === "ready_pr"
          ? "Approve marks this PR ready for review now."
          : action === "check_pr"
            ? "Approve queues a job to run the repository checks."
            : `Approve queues a job to ${verb}.`,
    dismiss: "Dismiss hides this proposal for a week.",
  };
}

/** Human verbs used in both the waiting reason and the approval explanation. */
export function proposalTask(action: string): string {
  return (
    (
      {
        implement_issue: "implement this issue",
        review_pr: "review this PR",
        check_pr: "run this PR's checks",
        check_release: "check this release",
        regenerate_release: "regenerate this release",
        address_review: "address this PR's review",
        fix_checks: "fix this PR's checks",
        resolve_conflicts: "resolve this PR's conflicts",
        ready_pr: "mark this PR ready",
        merge_pr: "merge this PR",
      } as Record<string, string>
    )[action] ?? action.replaceAll("_", " ")
  );
}

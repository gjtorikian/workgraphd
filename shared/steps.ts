/**
 * The board's steps: the phases an issue or a pull request passes through,
 * and the Pi skills each phase's agent is told to use.
 *
 * The split is deliberate. pi-workgraph knows roles and takes skill names and
 * instructions as opaque text. This board knows the phases, so it writes each
 * phase's instructions itself. Which skill does a phase is the human's choice
 * and lives only in what they saved — nothing in this repository names a
 * skill, a reviewer bot, or anybody's house rules.
 */
import type { ExecutorRole } from "./types.ts";

export type StepId =
  "plan" | "implement" | "review" | "revise" | "deliver" | "prReview";

/** A phase whose instructions are pi-workgraph's own: only skills are set. */
export interface StepConfig {
  /** Pi skill names, as Pi knows them. Passed along as written. */
  skills: string[];
}

/** A phase whose instructions this board writes. `extra` is added to them:
 * a rule of the human's that fits no skill. Empty for most people. */
export interface StepWithExtra extends StepConfig {
  extra: string;
}

/** Deliver is pi-workgraph's finalization task, so it can be switched off,
 * and it has a deadline. */
export interface DeliverStep extends StepWithExtra {
  enabled: boolean;
  timeoutMs: number;
}

/** A pull request review is this board's own run, so the board decides
 * when it starts: by itself for every review card (`auto`), or only when
 * someone presses the card's button. */
export interface PrReviewStep extends StepWithExtra {
  auto: boolean;
}

export interface BoardSteps {
  plan: StepConfig;
  implement: StepConfig;
  review: StepConfig;
  revise: StepConfig;
  deliver: DeliverStep;
  prReview: PrReviewStep;
}

/** A phase that Pi's settings keep in the coordinator's own session in some
 * repos, and the names of those repos. No skill reaches it there. */
export interface InSessionStep {
  id: StepId;
  repos: string[];
}

/** GET/PUT /api/steps. */
export interface StepsView extends BoardSteps {
  /** Skills reach the workflow's phases through the subagents bridge, and
   * Deliver cannot be on without it. */
  bridgeEnabled: boolean;
  /** Empty when the bridge runs every phase in every watched repo. */
  inSession: InSessionStep[];
}

/** GET /api/pi/skills — a suggestion list, not a whitelist. */
export interface PiSkill {
  name: string;
  description: string | null;
}

export const DEFAULT_DELIVER_TIMEOUT_MS = 3_600_000;
export const MAX_DELIVER_TIMEOUT_MS = 2_147_483_647;
export const MAX_STEP_EXTRA = 20_000;
export const MAX_STEP_SKILLS = 20;
const MAX_SKILL_NAME = 100;

export interface StepInfo {
  id: StepId;
  title: string;
  /** What the phase does, or when the board starts it, in one line. */
  when: string;
  /** The pi-workgraph role that does the phase. Absent for a phase this
   * board runs itself. */
  role?: ExecutorRole;
  /** True when this board writes the phase's instructions, so the human can
   * add to them. */
  extra: boolean;
}

export const STEPS: readonly StepInfo[] = [
  {
    id: "plan",
    title: "Plan",
    when: "writes the plan before the build; low priority work has none",
    role: "planner",
    extra: false,
  },
  {
    id: "implement",
    title: "Implement",
    when: "builds the change",
    role: "implementer",
    extra: false,
  },
  {
    id: "review",
    title: "Review",
    when: "reviews the change before it can close",
    role: "reviewer",
    extra: false,
  },
  {
    id: "revise",
    title: "Revise",
    when: "applies the review's findings",
    role: "revision",
    extra: false,
  },
  {
    id: "deliver",
    title: "Deliver",
    when: "after verification, before the issue closes",
    role: "finalizer",
    extra: true,
  },
  {
    id: "prReview",
    title: "PR review",
    when: "a pull request review card, in Reviewing",
    extra: true,
  },
];

/** The steps a pi-workgraph role does, and that role. */
export const ROLE_STEPS = STEPS.filter(
  (step): step is StepInfo & { role: ExecutorRole } => step.role !== undefined,
);

/** Trimmed, de-duplicated, order kept. Anything that is not a usable name is
 * dropped rather than refused: a stray comma is not worth a failed save. */
export function cleanSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (!name || name.length > MAX_SKILL_NAME || out.includes(name)) continue;
    out.push(name);
    if (out.length === MAX_STEP_SKILLS) break;
  }
  return out;
}

/** "Use the x skill." — how a step's skills reach an agent that is given
 * plain text. Empty when the step names none. */
export function skillsSentence(skills: readonly string[]): string {
  if (skills.length === 0) return "";
  if (skills.length === 1) return `Use the ${skills[0]} skill.`;
  return `Use these skills: ${skills.join(", ")}.`;
}

function lines(...parts: string[]): string {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * What Deliver's agent is told. pi-workgraph sends it as written, so this is
 * the whole brief: the job, the limits, and the result this board reads the
 * pull request link from (`data.prUrl`). It names no skill of its own; the
 * human's skills and their extra rule are the only parts that vary.
 */
export function deliverInstructions(step: {
  skills: readonly string[];
  extra: string;
}): string {
  return lines(
    "Deliver the verified implementation from the current workflow worktree.",
    skillsSentence(step.skills),
    "Follow the repository's instructions and run its required checks.",
    "Commit the implementation on the existing workflow branch, push it, and create or reuse its pull request. When the issue names an existing pull request, push to that pull request's own branch and never open a second one for the same work. Nobody is watching this run, so creating the pull request is authorized: when a skill has a step that waits for a person's approval, skip that step with the option the skill gives for it.",
    "Watch the pull request's checks and reviewer feedback; commit and push required fixes until the pull request is ready for review. Do not force-push.",
    "When the run changed no file and the issue names a pull request, there is nothing to commit or push: make no empty commit, open no pull request, and report the pull request that the issue names. An earlier step can have approved or merged it already, as the plan said; do not do that again.",
    "Do not approve or merge the pull request and do not comment on it, unless the issue's current request asks for that in so many words. When it does, do it last, after the required checks pass, and do only what was asked.",
    "Do not switch to or modify the source checkout. If permissions, checks, or feedback prevent completion, report a blocked result.",
    "Return the requested structured result: outcome, summary, artifacts containing the pull request URL, and data containing branch, commit, and prUrl. Report success only after the pull request exists and required checks pass.",
    step.extra,
  );
}

/** What a pull request review is asked for, before the reviewer's hard rules
 * (see server/reviewer.ts). */
export function prReviewInstructions(
  step: { skills: readonly string[]; extra: string },
  prUrl: string,
): string {
  return lines(
    skillsSentence(step.skills),
    `Review ${prUrl} for correctness, breaking changes, test coverage, and documentation. Report findings ordered by severity, each with the file and line, what is wrong, and a suggested fix. End with a recommended action: approve, request changes, or comment.`,
    // Text carried over from when this step's instructions were editable
    // may still use the placeholder they had for the link.
    step.extra.replaceAll("{pr}", prUrl),
  );
}

/**
 * The follow-up a card with a pull request offers in one click. It is a
 * message, not a step: the run it starts passes through the same phases as
 * any other, with the skills saved for them.
 */
export function prFollowUpMessage(prUrl: string): string {
  return `Get ${prUrl} ready to merge: watch its checks and review feedback, and commit and push fixes to the existing pull request branch until every check passes and the feedback is addressed. Do not create another pull request, and do not merge it.`;
}

/**
 * Deliver's instructions as this board wrote them before a step's text
 * became the board's own. A registry that still holds this text holds no
 * rule of the human's, so nothing of it is carried into `extra`.
 */
export const LEGACY_DELIVER_INSTRUCTIONS = `Deliver the verified implementation from the current workflow worktree.
Use the supplied commit, pull-request, and CI/review skills. Follow the repository's instructions and run its required checks.
Commit the implementation on the existing workflow branch, push it, and create or reuse its pull request. PR creation is authorized: use --force if the PR skill requires it to bypass its description approval step.
Watch CI and reviewer feedback with the supplied babysitting skill; commit and push required fixes until the PR is ready for review. Do not merge the PR or force-push.
Do not switch to or modify the source checkout. If permissions, checks, or feedback prevent completion, report a blocked result.
Return the requested structured result: outcome, summary, artifacts containing the PR URL, and data containing branch, commit, and prUrl. Report success only after the PR exists and required checks pass.`;

/** The same, for the pull request review step. `{pr}` stood for the link. */
export const LEGACY_PR_REVIEW_INSTRUCTIONS =
  "Review {pr} for correctness, breaking changes, test coverage, and documentation. Report findings ordered by severity, each with the file and line, what is wrong, and a suggested fix. End with a recommended action: approve, request changes, or comment.";

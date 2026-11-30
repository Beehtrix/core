/**
 * `diffci red-builds <owner/repo>`: how many of a repository's red pull request builds failed on checks the
 * author (or their coding agent) could have run before pushing.
 *
 * It reads CI history only, through GitHub's REST API, and runs nothing. For the most recent pull request
 * workflow runs it fetches the job list of every red run, the failure annotations of each failing check job,
 * and, for the runs it judges preventable, the head commit message (to spot agent co-author trailers).
 *
 * How a red run is judged (method of the Sentry and Paperclip studies, 2026-11-11):
 * - Each failing job is `infra` (only setup/install/cache steps failed, or no step failed: cancelled or
 *   timed out), `ci-only` (E2E, browser, deploy, release, lockfile and similar jobs no local check runs),
 *   or `check` (lint, format, typecheck, build, unit and integration tests). Names that match neither count
 *   as ci-only, so an unknown job can never inflate the preventable count.
 * - A failing check job is the PR's `own` failure when none of its annotation signatures (file + first
 *   message line, numbers and hashes blurred) also failed on a different PR in the window. A signature seen
 *   on several PRs is `shared`: a broken base branch or a test that fails for everyone, not this change.
 * - preventable: every failing job is an own check failure. partly: an own check failure next to other
 *   failures. likely: check failures with no annotations to confirm whose they are. flaky: the same head
 *   commit later passed in the same workflow.
 *
 * Every figure is an upper bound: it assumes the author ran the check and that it included the failing
 * test. Pacing follows DiffCI's outreach rules: authenticated, one call at a time, at least 1.2 s apart,
 * stop on Retry-After or when fewer than 1,000 calls remain in the hour.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

/**
 * 2 (2026-11-16): rows carry `branchAgent`, the report adds `byBranchAgent`, and an agent
 * found by its branch prefix is named (`"copilot"`) with `source: "branch"` instead of `"branch prefix"`.
 */
export const RED_BUILDS_SCHEMA = 3;

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

const INFRA_STEP = /set up|setup|checkout|install|cache|download|upload|restore|docker|login|post /i;
/** Jobs no local check can stand in for, whatever else the name says ("e2e tests" is not a unit test). */
const CI_ONLY_STRONG = /\b(e2e|end[- ]to[- ]end|playwright|cypress|puppeteer|selenium|browserstack|deploy(ment)?|preview|docker|lighthouse|chromatic|percy|visual)\b/i;
/** CI-side jobs that lose to a check word: "Typecheck + Release Registry" is still a typecheck. */
const CI_ONLY_JOB = /\b(release|publish|image|container|bench(mark)?s?|perf(ormance)?|size[- ]?(limit|check)?|bundle[- ]?size|codeql|security|snyk|dependency[- ]review|licen[cs]e|label(er)?|stale|triage|storybook|cla|dco|semantic|pr[- ]title|changeset|lockfile|danger|codecov|coverage[- ]upload|vercel|netlify|sonar)\b/i;
const CHECK_JOB = /\b(lint(ing)?|eslint|biome|prettier|format(ting)?|fmt|style|typecheck|type[- ]?check(ing)?|types|tsc|mypy|pyright|clippy|vet|build|compile|unit|tests?|suites?|vitest|jest|mocha|pytest|spec|integration|check)\b/i;
/** Aggregate gate jobs ("all required jobs passed"): they fail because another job did, so they are ignored
 * whenever another job in the same run failed too. */
const AGGREGATE_JOB = /^(verify|gate|ci|required|all[- ]?(required|checks|jobs|green)?([- ]?(passed|pass|green|ok))?|ci[- ]?(ok|success|passed|status|result)|status|summary|results?|conclusion|done|complete|finish(ed)?|success|alls-green|check[- ]results?)$/i;
/** Gate jobs named after what they check: "Unit Tests - Status Check", "require-all-checks-to-pass". */
const AGGREGATE_SUFFIX = /(^|\s-\s|\s)(status[- ]checks?|requires?d?[- ]all[- ]checks?([- ]to)?[- ](pass(ed)?|succeed(ed)?))$/i;
/** Workflows whose every job is a local check, so a job named only by its matrix ("JavaScript (Node.js 24)
 * 1/4") inherits the workflow's kind. Kept narrow: a workflow called "CI" or "Build and Test" says nothing. */
const LOCAL_CHECK_WORKFLOW = /\b(unit[- ]?tests?|lint(ing)?|typecheck|type[- ]?checks?|static[- ]analysis)\b/i;
const CI_ONLY_STEP = /lockfile|lock file|migration ordering/i;
const GENERIC_ANNOTATION = /process completed with exit code|^command failed|elifecycle|exited with code/i;
const TIMEOUT = /timed out|timeout/i;
const AGENT_TRAILER = /co-authored-by:[^\n]*?\b(claude|cursor|copilot|codex|devin|openai|anthropic|jules|aider|windsurf)\b|generated with \[?(claude code|codex)/i;
const AGENT_BRANCH = /^(claude|codex|copilot|cursor|devin|jules)[/-]/i;

export type JobBucket = "infra" | "ci-only" | "check";
export type Verdict = "preventable" | "partly" | "likely" | "shared" | "ci-only" | "flaky" | "infra";
export const VERDICTS: readonly Verdict[] = ["preventable", "partly", "likely", "shared", "ci-only", "flaky", "infra"];

export interface RunSummary {
  id: number;
  workflowId: number;
  workflowName: string;
  attempt: number;
  headSha: string;
  headBranch: string;
  headRepo: string;
  conclusion: string | null;
  createdAt: string;
  /** Who triggered the run. Used only to count distinct authors; never written to the report. */
  actor?: string;
}

export interface JobSummary {
  id: number;
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  failedSteps: string[];
  /**
   * False when GitHub returned no step list for the job. It drops step data on old runs (seen on github/gh-aw
   * runs seven months old, 2026-11-16), so "no failed step" then means "unknown", not "cancelled".
   */
  stepsKnown?: boolean;
}

export interface Annotation {
  path: string | null;
  title: string | null;
  message: string | null;
  level: string | null;
}

export interface Patterns {
  checkJob: RegExp;
  ciOnlyJob: RegExp;
}

export const DEFAULT_PATTERNS: Patterns = { checkJob: CHECK_JOB, ciOnlyJob: CI_ONLY_JOB };

export function bucketJob(job: JobSummary, patterns: Patterns = DEFAULT_PATTERNS, workflowName = ""): JobBucket {
  if (job.stepsKnown === false) {
    // No step data: a failed job is judged by its name alone; a cancelled or timed-out one stays infra.
    if (job.conclusion !== "failure") return "infra";
  } else if (job.failedSteps.length === 0) return "infra"; // cancelled, timed out or runner lost: no step failed
  if (job.failedSteps.length > 0 && job.failedSteps.every((step) => INFRA_STEP.test(step))) return "infra";
  if (job.failedSteps.length > 0 && job.failedSteps.every((step) => CI_ONLY_STEP.test(step))) return "ci-only";
  // The job's own name, without a "Workflow / " prefix, decides. CI-only wins so "e2e tests" is not a check.
  const name = jobName(job);
  // A --ci-only-jobs override wins outright; by default only the strong CI-only words beat a check word.
  const ciOnlyFirst = patterns.ciOnlyJob === CI_ONLY_JOB ? CI_ONLY_STRONG : patterns.ciOnlyJob;
  if (ciOnlyFirst.test(name)) return "ci-only";
  if (patterns.checkJob.test(name)) return "check";
  if (LOCAL_CHECK_WORKFLOW.test(workflowName) && !CI_ONLY_STRONG.test(workflowName) && !patterns.ciOnlyJob.test(name)) return "check";
  return "ci-only"; // a CI-side job by name, or one matching neither list: never inflates the preventable count
}

/** The job's own name, without a "Workflow / " or "caller / " prefix. */
function jobName(job: JobSummary): string {
  return (job.name.split(" / ").at(-1) ?? job.name).trim();
}

export function isAggregateJob(job: JobSummary): boolean {
  // A matrix suffix ("gate (ubuntu-24.04)", storytold/vectorcraft 2026-11-30) is not part of the job's role.
  const name = jobName(job).replace(/\s*\([^()]*\)$/, "").replace(/[()]/g, "").trim();
  return AGGREGATE_JOB.test(name) || AGGREGATE_SUFFIX.test(name) || GATE_JOB.test(name);
}

/** Gate jobs named "PR Gate", "CI Gate" (microsoft/vscode, microsoft/typespec, 2026-11-16): they only report
 * that another job failed. Read as CI-only, they made every red run on those repositories CI-only. */
const GATE_JOB = /^(pr|ci|merge|build|test|checks?)[- ]?gate$/i;

/** Failure signatures of one job: annotation path, title and first message line, with volatile parts blurred. */
export function signatures(annotations: Annotation[]): Set<string> {
  const out = new Set<string>();
  for (const a of annotations) {
    if (a.level !== "failure") continue;
    const first = (a.message ?? "").trim().split(/\r?\n/)[0] ?? "";
    if (GENERIC_ANNOTATION.test(first) || (!first && !a.title)) continue;
    if (!a.path || a.path === ".github") continue; // runner-level messages, not a test or lint failure
    const text = `${a.path} :: ${a.title ?? ""} :: ${first}`.replace(/\/tmp\/\S+|[0-9a-f]{7,}|\d+(\.\d+)?/g, "#");
    out.add(text.slice(0, 300));
  }
  return out;
}

/** A red run where no job started (zero jobs, or all skipped): a workflow that failed to start, typically a fork
 * PR's run that GitHub rejected. Nothing was checked, so it is not a red build of the change. */
export function nothingRan(jobs: JobSummary[]): boolean {
  return jobs.every((job) => !job.startedAt || job.conclusion === "skipped");
}

function minutes(job: JobSummary): number {
  if (!job.startedAt || !job.completedAt) return 0;
  return Math.max(0, (Date.parse(job.completedAt) - Date.parse(job.startedAt)) / 60_000);
}

export interface RedRun {
  run: number;
  workflow: string;
  attempt: number;
  fork: boolean;
  verdict: Verdict;
  failingJobs: Array<{ name: string; bucket: JobBucket; ownership?: "own" | "shared" | "timeout" | "unknown" }>;
  runnerMinutes: number;
  /**
   * The coding agent the head branch is named after (`copilot/fix-123` -> "copilot"), or null. Free: no API
   * call. The branch name itself is left out, since names such as `jane/fix` can carry a user name.
   */
  branchAgent: string | null;
  /** Preventable runs only: agent co-author trailer or branch prefix, after reading the head commit. */
  agent?: { written: boolean; marker: string; source: "trailer" | "branch" | ""; commitRead: boolean };
}

export interface ClassifyInput {
  repository: string;
  runs: RunSummary[];
  /** Jobs of the latest attempt of each red run, by run id. Missing: the job list could not be read. */
  jobs: Map<number, JobSummary[]>;
  /** Failure annotations by job id. Missing: not fetched or unreadable. */
  annotations: Map<number, Annotation[]>;
  patterns?: Patterns;
}

/** Pure: sorts every red run whose jobs were read into one verdict. */
/**
 * One key per pull request: its head repository and branch. GitHub links no pull request to runs from forks,
 * so the branch is the one identity every run has.
 */
/**
 * Who wrote a run's pull request, as far as the run shows: the fork's owner for a fork, otherwise the actor unless it
 * is a bot. Null when the run can't say. Used only to count distinct authors; never written to the report.
 */
export function runAuthor(repository: string, run: RunSummary): string | null {
  const owner = run.headRepo.split("/")[0] ?? "";
  if (run.headRepo && run.headRepo.toLowerCase() !== repository.toLowerCase() && owner) return owner.toLowerCase();
  if (run.actor && !/\[bot\]$/i.test(run.actor)) return run.actor.toLowerCase();
  return null;
}

export function pullRequestKey(run: RunSummary): string {
  return `${run.headRepo}:${run.headBranch}`;
}

export function classify(input: ClassifyInput): RedRun[] {
  const patterns = input.patterns ?? DEFAULT_PATTERNS;
  const passed = new Set(input.runs.filter((r) => r.conclusion === "success").map((r) => `${r.workflowId}:${r.headSha}`));
  const prKey = pullRequestKey;
  const failingOf = (jobs: JobSummary[]) => jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out");

  // Which PRs each failure signature, and each failing check job, appeared on across the whole window.
  const seen = new Map<string, Set<string>>();
  const jobFailedOn = new Map<string, Set<string>>();
  for (const run of input.runs) {
    const jobs = input.jobs.get(run.id);
    if (run.conclusion !== "failure" || !jobs) continue;
    for (const job of failingOf(jobs)) {
      if (bucketJob(job, patterns, run.workflowName) !== "check") continue;
      if (!jobFailedOn.has(job.name)) jobFailedOn.set(job.name, new Set());
      jobFailedOn.get(job.name)!.add(prKey(run));
      for (const sig of signatures(input.annotations.get(job.id) ?? [])) {
        if (!seen.has(sig)) seen.set(sig, new Set());
        seen.get(sig)!.add(prKey(run));
      }
    }
  }

  // A check job with no annotations that fails on most pull requests is broken for everyone, not for this
  // change (continue's jetbrains-tests failed on all 185 red runs). It counts as shared, never as own.
  const prs = new Set(input.runs.map(prKey)).size;
  const brokenForEveryone = (name: string) => {
    const failedOn = jobFailedOn.get(name)?.size ?? 0;
    return failedOn >= 5 && failedOn * 2 >= prs;
  };

  const rows: RedRun[] = [];
  for (const run of input.runs) {
    const jobs = input.jobs.get(run.id);
    if (run.conclusion !== "failure" || !jobs || nothingRan(jobs)) continue;
    const allFailing = failingOf(jobs);
    // A gate job that only reports "something else failed" says nothing on its own.
    const failing = allFailing.some((j) => !isAggregateJob(j)) ? allFailing.filter((j) => !isAggregateJob(j)) : allFailing;
    const detail = failing.map((job) => {
      const bucket = bucketJob(job, patterns, run.workflowName);
      if (bucket !== "check") return { name: job.name, bucket };
      const annotations = input.annotations.get(job.id);
      const sigs = signatures(annotations ?? []);
      let ownership: "own" | "shared" | "timeout" | "unknown";
      if (sigs.size === 0) ownership = brokenForEveryone(job.name) ? "shared" : "unknown";
      else if ([...sigs].every((s) => TIMEOUT.test(s))) ownership = "timeout";
      else if ([...sigs].some((s) => !TIMEOUT.test(s) && (seen.get(s)?.size ?? 0) > 1)) ownership = "shared";
      else ownership = "own";
      return { name: job.name, bucket, ownership };
    });
    const real = detail.filter((d) => d.bucket !== "infra");
    const checks = real.filter((d) => d.bucket === "check");
    const ciOnly = real.some((d) => d.bucket === "ci-only");
    let verdict: Verdict;
    if (real.length === 0) verdict = "infra";
    else if (passed.has(`${run.workflowId}:${run.headSha}`)) verdict = "flaky";
    else if (checks.length === 0) verdict = "ci-only";
    else if (checks.every((d) => d.ownership === "own") && !ciOnly) verdict = "preventable";
    else if (checks.some((d) => d.ownership === "own")) verdict = "partly";
    else if (checks.every((d) => d.ownership === "unknown") && !ciOnly) verdict = "likely";
    else if (checks.some((d) => d.ownership === "shared")) verdict = "shared";
    else verdict = ciOnly ? "ci-only" : "likely";
    rows.push({
      run: run.id,
      workflow: run.workflowName,
      attempt: run.attempt,
      fork: run.headRepo !== input.repository,
      verdict,
      failingJobs: detail,
      runnerMinutes: Math.round(jobs.reduce((sum, job) => sum + minutes(job), 0) * 10) / 10,
      branchAgent: branchAgent(run.headBranch),
    });
  }
  return rows;
}

/** The coding agent a branch is named after: `copilot/fix-123` and `claude-fix` give "copilot" and "claude". */
export function branchAgent(branch: string): string | null {
  return AGENT_BRANCH.exec(branch)?.[1]?.toLowerCase() ?? null;
}

export function agentMarker(message: string, branch: string): { written: boolean; marker: string; source: "trailer" | "branch" | "" } {
  const trailer = AGENT_TRAILER.exec(message);
  if (trailer) return { written: true, marker: (trailer[1] ?? trailer[2] ?? "agent").toLowerCase(), source: "trailer" };
  const fromBranch = branchAgent(branch);
  if (fromBranch) return { written: true, marker: fromBranch, source: "branch" };
  return { written: false, marker: "", source: "" };
}

/** Pull request runs and red-run verdicts for one group of branches. */
export interface BranchAgentSlice {
  pullRequestRuns: number;
  /** Runs that actually ran: not waiting for approval, skipped, still running, or failed before any job. */
  ranRuns: number;
  redRuns: number;
  analysed: number;
  verdicts: Record<Verdict, number>;
  preventableRunnerMinutes: number;
}

/** Key in `byBranchAgent` for runs whose branch names no coding agent. */
export const NO_AGENT_BRANCH = "other";

export interface RedBuildsReport {
  schemaVersion: typeof RED_BUILDS_SCHEMA;
  repository: string;
  /** The workflow whose pull request runs were read. */
  workflow: string | null;
  window: { from: string; to: string } | null;
  pullRequestRuns: number;
  /**
   * Runs that actually ran, the denominator for red rates. Left out: runs waiting for approval
   * (`action_required`, common on coding-agent pull requests), skipped, startup failures, still queued or
   * running, and runs marked failed although no job started.
   */
  ranRuns: number;
  /** Red runs where at least one job ran. */
  redRuns: number;
  /** Runs GitHub marked failed although no job started (workflow startup failures); left out of redRuns. */
  neverStarted: number;
  analysed: number;
  unreadable: number;
  /** Per verdict: red runs, their runner-minutes, and the distinct pull requests they came from. */
  verdicts: Record<Verdict, { runs: number; runnerMinutes: number; pullRequests: number }>;
  /** Distinct pull requests among the analysed red runs. */
  redPullRequests: number;
  /**
   * The most preventable runs from any one pull request. Every push to a branch whose checks fail is another
   * red run, so one long-lived branch (often a maintainer letting CI run the tests) can dominate the run count.
   */
  largestPreventablePullRequest: number;
  /** Distinct people who triggered the preventable runs: a count only, no names. */
  preventableAuthors: number;
  agentWrittenPreventable: number;
  /**
   * The same counts split by the coding agent each run's head branch is named after (`copilot`, `claude`...),
   * with every other branch under `other`. Branch prefixes undercount agents that use ordinary branch names.
   */
  byBranchAgent: Record<string, BranchAgentSlice>;
  stoppedEarly: string | null;
  rows: RedRun[];
}

function sliceByBranchAgent(runs: RunSummary[], rows: RedRun[], neverStartedIds: ReadonlySet<number>): Record<string, BranchAgentSlice> {
  const slices: Record<string, BranchAgentSlice> = {};
  const sliceOf = (agent: string | null) => {
    const key = agent ?? NO_AGENT_BRANCH;
    return slices[key] ??= {
      pullRequestRuns: 0, ranRuns: 0, redRuns: 0, analysed: 0, preventableRunnerMinutes: 0,
      verdicts: Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>,
    };
  };
  for (const run of runs) {
    const slice = sliceOf(branchAgent(run.headBranch));
    slice.pullRequestRuns++;
    if (ran(run) && !neverStartedIds.has(run.id)) slice.ranRuns++;
    if (run.conclusion === "failure" && !neverStartedIds.has(run.id)) slice.redRuns++;
  }
  for (const row of rows) {
    const slice = sliceOf(row.branchAgent);
    slice.analysed++;
    slice.verdicts[row.verdict]++;
    if (row.verdict === "preventable") slice.preventableRunnerMinutes += row.runnerMinutes;
  }
  for (const slice of Object.values(slices)) slice.preventableRunnerMinutes = Math.round(slice.preventableRunnerMinutes);
  return slices;
}

/** `neverStarted`: the runs marked failed although no job started, as ids (for the per-agent split) or a count. */
export function summarise(repository: string, runs: RunSummary[], rows: RedRun[], stoppedEarly: string | null, neverStarted: number | ReadonlySet<number> = 0): RedBuildsReport {
  const neverStartedIds = typeof neverStarted === "number" ? new Set<number>() : neverStarted;
  const neverStartedCount = typeof neverStarted === "number" ? neverStarted : neverStarted.size;
  const verdicts = Object.fromEntries(VERDICTS.map((v) => [v, { runs: 0, runnerMinutes: 0, pullRequests: 0 }])) as RedBuildsReport["verdicts"];
  const byId = new Map(runs.map((run) => [run.id, run]));
  const pullRequestsOf = Object.fromEntries(VERDICTS.map((v) => [v, new Set<string>()])) as Record<Verdict, Set<string>>;
  const redPullRequests = new Set<string>();
  const preventablePerPullRequest = new Map<string, number>();
  const preventableKeys = new Set<string>();
  for (const row of rows) {
    verdicts[row.verdict].runs++;
    verdicts[row.verdict].runnerMinutes += row.runnerMinutes;
    const run = byId.get(row.run);
    const key = run ? pullRequestKey(run) : `run:${row.run}`;
    pullRequestsOf[row.verdict].add(key);
    redPullRequests.add(key);
    if (row.verdict === "preventable") {
      preventablePerPullRequest.set(key, (preventablePerPullRequest.get(key) ?? 0) + 1);
      preventableKeys.add(key);
    }
  }
  // One author per pull request, from any of its runs: a bot pushing a fix commit (autofix-ci) or a maintainer
  // re-running a fork's workflow becomes the run's actor, and counting per run then splits one person into two.
  const authorOfPullRequest = new Map<string, string>();
  for (const run of runs) {
    const key = pullRequestKey(run);
    if (!preventableKeys.has(key) || authorOfPullRequest.has(key)) continue;
    const author = runAuthor(repository, run);
    if (author) authorOfPullRequest.set(key, author);
  }
  const preventableAuthors = new Set([...preventableKeys].map((key) => authorOfPullRequest.get(key) ?? key));
  for (const v of VERDICTS) {
    verdicts[v].runnerMinutes = Math.round(verdicts[v].runnerMinutes);
    verdicts[v].pullRequests = pullRequestsOf[v].size;
  }
  const times = runs.map((r) => r.createdAt).sort();
  const red = runs.filter((r) => r.conclusion === "failure").length - neverStartedCount;
  return {
    schemaVersion: RED_BUILDS_SCHEMA,
    repository,
    workflow: runs[0]?.workflowName ?? null,
    window: times.length ? { from: times[0]!, to: times.at(-1)! } : null,
    pullRequestRuns: runs.length,
    ranRuns: runs.filter(ran).length - neverStartedCount,
    redRuns: red,
    neverStarted: neverStartedCount,
    analysed: rows.length,
    unreadable: red - rows.length,
    verdicts,
    redPullRequests: redPullRequests.size,
    largestPreventablePullRequest: Math.max(0, ...preventablePerPullRequest.values()),
    preventableAuthors: preventableAuthors.size,
    agentWrittenPreventable: rows.filter((r) => r.verdict === "preventable" && r.agent?.written).length,
    byBranchAgent: sliceByBranchAgent(runs, rows, neverStartedIds),
    stoppedEarly,
    rows,
  };
}

const LABELS: Record<Verdict, string> = {
  preventable: "Preventable before the push",
  partly: "Partly preventable",
  likely: "Likely preventable (unconfirmed)",
  shared: "Shared with other PRs",
  "ci-only": "CI-only (E2E, deploy, lockfile...)",
  flaky: "Flaky (same commit passed later)",
  infra: "Infrastructure (setup, cancelled)",
};

const NOTES: Partial<Record<Verdict, string>> = {
  preventable: "the PR's own lint, type, build or test failure",
  likely: "check jobs failed, but no annotations say whose",
  shared: "the same failure on other PRs: a broken base, not this change",
};

function pct(part: number, whole: number): string {
  return whole ? `${Math.round((part / whole) * 100)}%` : "0%";
}

/** A run that finished after its jobs ran (pass or fail), as opposed to waiting, skipped or still running. */
function ran(run: RunSummary): boolean {
  return run.conclusion !== null && !IDLE_CONCLUSION.has(run.conclusion);
}

/** A table of the per-agent split, shown only when some branch is named after a coding agent. */
function formatBranchAgents(report: RedBuildsReport): string[] {
  const agents = Object.keys(report.byBranchAgent).filter((key) => key !== NO_AGENT_BRANCH).sort();
  if (agents.length === 0) return [];
  const lines = ["", `${"By branch prefix".padEnd(20)}${"PR runs".padStart(9)}${"ran".padStart(7)}${"red".padStart(12)}${"preventable".padStart(16)}`];
  for (const key of [...agents, NO_AGENT_BRANCH]) {
    const slice = report.byBranchAgent[key];
    if (!slice) continue;
    const label = key === NO_AGENT_BRANCH ? "other branches" : `${key}/...`;
    const red = `${slice.redRuns} (${pct(slice.redRuns, slice.ranRuns)})`;
    const preventable = `${slice.verdicts.preventable} of ${slice.analysed}`;
    lines.push(`  ${label.padEnd(18)}${String(slice.pullRequestRuns).padStart(9)}${String(slice.ranRuns).padStart(7)}${red.padStart(12)}${preventable.padStart(16)}`);
  }
  lines.push("Red is a share of the runs that ran: runs waiting for approval, skipped or still running are left out.");
  lines.push("Agents that use ordinary branch names count under other branches.");
  return lines;
}

/** One pull request holds most of the preventable runs (at least 3, and more than half). */
export function dominated(report: RedBuildsReport): boolean {
  const largest = report.largestPreventablePullRequest;
  return largest >= 3 && largest * 2 > report.verdicts.preventable.runs;
}

export function formatReport(report: RedBuildsReport): string {
  const lines: string[] = [`DiffCI red-build check: ${report.repository}${report.workflow ? ` · workflow "${report.workflow}"` : ""}`];
  if (!report.window) {
    lines.push("", "No pull request workflow runs found.");
    return lines.join("\n");
  }
  lines.push(
    `${report.window.from.slice(0, 16).replace("T", " ")} to ${report.window.to.slice(0, 16).replace("T", " ")} UTC · ${report.pullRequestRuns} pull request runs, ${report.redRuns} red (${pct(report.redRuns, report.ranRuns)}${report.ranRuns === report.pullRequestRuns ? "" : ` of the ${report.ranRuns} that ran`})`,
  );
  if (report.neverStarted > 0) lines.push(`${report.neverStarted} more runs were marked failed although no job started (the workflow failed to start); they are not counted as red.`);
  if (report.unreadable > 0) lines.push(`${report.unreadable} red runs could not be read and are left out.`);
  if (report.analysed === 0) {
    lines.push("", "No red runs to analyse.");
    return lines.join("\n");
  }
  lines.push("", `${"Red runs by cause".padEnd(38)}${"runs".padStart(6)}${"PRs".padStart(6)}${"runner-min".padStart(12)}`);
  for (const v of VERDICTS) {
    const { runs, runnerMinutes, pullRequests } = report.verdicts[v];
    if (runs === 0 && v !== "preventable") continue;
    const note = NOTES[v] ? `  ${NOTES[v]}` : "";
    lines.push(`  ${LABELS[v].padEnd(36)}${String(runs).padStart(6)}${String(pullRequests).padStart(6)}${runnerMinutes.toLocaleString("en-US").padStart(12)}${note}`);
    if (v === "preventable" && runs > 0) lines.push(`    ${"written by a coding agent".padEnd(34)}${String(report.agentWrittenPreventable).padStart(6)}`);
  }
  const p = report.verdicts.preventable.runs;
  const likely = report.verdicts.likely.runs;
  lines.push(
    "",
    `Up to ${p} of ${report.analysed} red runs (${pct(p, report.analysed)}) failed only on checks the author could have run before pushing.`,
    ...(likely ? [`${likely} more failed on such checks without annotations, so whose failure it was is unconfirmed.`] : []),
    ...(p ? [`By pull request: ${report.verdicts.preventable.pullRequests} of ${report.redPullRequests} red pull requests (${pct(report.verdicts.preventable.pullRequests, report.redPullRequests)}), from ${report.preventableAuthors} ${report.preventableAuthors === 1 ? "author" : "authors"}.`] : []),
    ...(dominated(report) ? [
      `One pull request accounts for ${report.largestPreventablePullRequest} of the ${p} preventable runs. Every push to a branch whose checks fail counts again,`,
      "so a long-lived branch where someone lets CI run the tests (often a maintainer's) can dominate: read the pull request count first.",
    ] : []),
    "That is an upper bound: it assumes the check ran and covered the failing test. CI history only; nothing was run.",
    ...formatBranchAgents(report),
    "",
    "Catch these inside your coding agent's loop, before the push: npx @diffci.com/diffci init",
    "Method: https://github.com/DiffCI/core/blob/main/docs/red-builds.md",
  );
  if (report.stoppedEarly) lines.push("", `Stopped early: ${report.stoppedEarly}. The figures cover what was read.`);
  return lines.join("\n");
}

// --- GitHub access -----------------------------------------------------------------------------------

export type GitHubGet = (path: string) => Promise<{ status: number; body: unknown }>;

export class StopCollection extends Error {}

/** Waits before each retry of a dropped connection or a GitHub 5xx (about 3.5 minutes in all). */
const NETWORK_RETRY_MS = [10_000, 30_000, 60_000, 120_000];

/** Paced, read-only GitHub REST client: >= 1.2 s between calls, stops on Retry-After, a low quota or a network that stays down. */
export function githubClient(token: string, options: { minIntervalMs?: number; minRemaining?: number; fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): GitHubGet {
  const interval = options.minIntervalMs ?? 1200;
  const floor = options.minRemaining ?? 1000;
  const fetchFn = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let last = 0;
  return async (path) => {
    const wait = last + interval - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const request = () => fetchFn(`https://api.github.com/${path}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "User-Agent": "diffci-red-builds", "X-GitHub-Api-Version": "2022-11-28" },
    });
    // A dropped connection ("fetch failed") or a GitHub 5xx is not an answer: retry with growing waits, then stop
    // and report what was read, as on a low quota. One bad minute of network must not discard an hour of calls.
    let res: Response | undefined;
    let failure = "";
    for (let attempt = 0; ; attempt++) {
      try {
        res = await request();
        if (res.status < 500) break;
        failure = `GitHub answered HTTP ${res.status}`;
      } catch (error) {
        failure = (error as Error)?.message || "the connection failed";
      }
      if (attempt === NETWORK_RETRY_MS.length) throw new StopCollection(`${failure} on ${path.split("?")[0]}, ${attempt + 1} times`);
      await sleep(NETWORK_RETRY_MS[attempt]);
      last = Date.now();
    }
    if (res.headers.get("retry-after")) throw new StopCollection(`GitHub asked to slow down (Retry-After on ${path.split("?")[0]})`);
    const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? "Infinity");
    const body = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    if (res.status === 401) throw new Error("GitHub rejected the token (401)");
    if (res.status === 403 && remaining === 0) throw new StopCollection("the hourly GitHub API quota is used up");
    if (remaining < floor) throw new StopCollection(`fewer than ${floor} GitHub API calls left this hour`);
    return { status: res.status, body };
  };
}

/** Workflows that run on pull requests but are not the test CI: scanners, previews, benchmarks, bots. */
const NOT_MAIN_WORKFLOW = /\b(preview|codeql|security|semgrep|sonar(qube|cloud)?|snyk|scorecard|bench(mark)?s?|size|label(er|s)?|stale|triage|greet(ings?)?|welcome|translations?|i18n|docs?|documentation|docker|image|deploy(ment)?|release|licen[cs]e|title|conventional|commits?|semantic|submodule|e2e|end ?(to|2) ?end|playwright|cypress|lighthouse|dependabot|renovate|cla|dco|changeset|storybook|chromatic|clean(up)?|caches?|housekeeping|perf(ormance)?|ios|android|links?|link ?check(er)?|re ?reviews?|reviews?|reviewer|investigator|monitor|scanner|fixer|evals?|probe|workflows? tests?)\b/i;
/**
 * GitHub Agentic Workflows (gh-aw) compile each agent workflow to `<name>.lock.yml`. They run AI agents on
 * pull requests (reviewers, CI investigators) for a long time, and were picked as "the main CI" on
 * github/gh-aw, dotnet/sdk and Azure/azure-sdk-for-net (2026-11-16). They are never the test CI.
 */
const AGENTIC_WORKFLOW_FILE = /\.lock\.ya?ml$/i;
/** Names and file names the main pull request CI usually has. */
const MAIN_WORKFLOW = /\b(ci|cd|tests?|pipeline|pr|pull[-_ ]request|build|checks?|main|verify|validate|unit|unittests?|lint|quality)\b/i;
/** Test words: a tie-breaker between two CI-looking workflows of about the same weight (unit tests over lint). */
const TEST_WORKFLOW = /\b(tests?|unit|unittests?|ci)\b/i;
/** Runs that waited for approval or never ran: their wall-clock time is waiting, not CI. */
const IDLE_CONCLUSION = new Set(["action_required", "skipped", "startup_failure"]);
/** No real pull request run takes longer; a longer span is a run left waiting or queued. */
const MAX_RUN_MINUTES = 360;

/** True when every word of the name is a generic CI word ("PR Checks", "Test CI", "02-unittest"), so it is
 * the repository's main CI rather than one sub-project's ("CLI PR Checks"). */
function genericName(name: string): boolean {
  const words = name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return words.length > 0 && words.every((word) => MAIN_WORKFLOW.test(word) || word === "and" || word === "run");
}

function workflowScore(name: string, path: string, minutes: number): { score: number; main: boolean } {
  const text = `${name} ${path.replace(/\.ya?ml$/, "").replace(/[-_.]/g, " ")}`;
  const notMain = NOT_MAIN_WORKFLOW.test(text) || AGENTIC_WORKFLOW_FILE.test(path);
  const main = MAIN_WORKFLOW.test(text) && !notMain;
  const score = (minutes + 0.01) * (notMain ? 0.05 : 1) * (MAIN_WORKFLOW.test(text) ? 2 : 1)
    * (main && TEST_WORKFLOW.test(text) ? 1.05 : 1) * (main && genericName(name) ? 1.5 : 1);
  return { score, main };
}

/**
 * The main pull request CI among one sample page of runs: wall-clock minutes per workflow, doubled when
 * its name or file looks like CI and cut to 5% when it looks like a scanner, preview, benchmark or bot.
 * Plain "most minutes" picked SonarQube, Benchmarks and preview builds on real repositories.
 */
export function pickMainWorkflow(sample: any[]): { id: number; name: string; path: string; confident: boolean } | undefined {
  const weight = new Map<number, { name: string; path: string; minutes: number }>();
  for (const r of sample) {
    const span = (Date.parse(r.updated_at) - Date.parse(r.run_started_at ?? r.created_at)) / 60_000;
    const path = String(r.path ?? "").replace(/^\.github\/workflows\//, "");
    const entry = weight.get(r.workflow_id) ?? { name: String(r.name ?? r.workflow_id), path, minutes: 0 };
    if (!IDLE_CONCLUSION.has(r.conclusion) && Number.isFinite(span) && span > 0) entry.minutes += Math.min(span, MAX_RUN_MINUTES);
    weight.set(r.workflow_id, entry);
  }
  let best: { id: number; name: string; path: string; score: number; main: boolean } | undefined;
  for (const [id, w] of weight) {
    const { score, main } = workflowScore(w.name, w.path, w.minutes);
    if (!best || score > best.score) best = { id, name: w.name, path: w.path, score, main };
  }
  return best && { id: best.id, name: best.name, path: best.path, confident: best.main };
}

/** Likely main CI workflows from the repository's workflow list, best first, for a --workflow suggestion. */
export function suggestWorkflows(workflows: any[]): string[] {
  return workflows
    .filter((w) => w.state === "active" && String(w.path ?? "").startsWith(".github/workflows/"))
    .map((w) => {
      const file = String(w.path).replace(/^\.github\/workflows\//, "");
      return { file, name: String(w.name ?? file), ...workflowScore(String(w.name ?? file), file, 1) };
    })
    .filter((w) => w.main)
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .slice(0, 5)
    .map((w) => `${w.file} ("${w.name}")`);
}

export interface CollectOptions {
  repository: string;
  get: GitHubGet;
  maxRuns: number;
  workflow?: string;
  patterns?: Patterns;
  log?: (line: string) => void;
}

/** Fetches runs, jobs, annotations and commit messages, then classifies. Partial data on a stop. */
export async function collectRedBuilds(options: CollectOptions): Promise<RedBuildsReport> {
  const { repository, get } = options;
  const log = options.log ?? (() => undefined);
  const patterns = options.patterns ?? DEFAULT_PATTERNS;
  const runs: RunSummary[] = [];
  const jobs = new Map<number, JobSummary[]>();
  const annotations = new Map<number, Annotation[]>();
  let stoppedEarly: string | null = null;
  let workflow = options.workflow;
  let workflowLabel = workflow ?? "";

  try {
    if (!workflow) {
      // Default: the heaviest pull request workflow (most wall-clock time in one sample page), which is the
      // main CI in practice. Counting runs of every workflow lets labelers and bots flood the window.
      const { status, body } = await get(`repos/${repository}/actions/runs?event=pull_request&per_page=100`);
      if (status === 404) throw new Error(`${repository} not found, or its Actions history is not visible to this token`);
      if (status !== 200) throw new Error(`listing workflow runs failed (HTTP ${status})`);
      const chosen = pickMainWorkflow((body as { workflow_runs?: any[] })?.workflow_runs ?? []);
      if (!chosen) return summarise(repository, [], [], null);
      if (!chosen.confident) {
        // Only scanners, cleanups or bots ran in the sample: guessing would analyse the wrong workflow.
        const list = await get(`repos/${repository}/actions/workflows?per_page=100`);
        const suggestions = list.status === 200 ? suggestWorkflows((list.body as { workflows?: any[] })?.workflows ?? []) : [];
        throw new Error(`no workflow among the latest pull request runs looks like the main CI (the busiest was "${chosen.name}", ${chosen.path}). Pass --workflow <file>${suggestions.length ? `; likely candidates: ${suggestions.join(", ")}` : ""}`);
      }
      workflow = String(chosen.id);
      workflowLabel = chosen.name;
      log(`Using the "${workflowLabel}" workflow (${chosen.path}), which looks like the main pull request CI. Pass --workflow to choose another.`);
    }
    const base = `repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/runs`;
    for (let page = 1; runs.length < options.maxRuns; page++) {
      const { status, body } = await get(`${base}?event=pull_request&per_page=100&page=${page}`);
      if (status === 404) throw new Error(`${repository} workflow ${workflow} not found, or its Actions history is not visible to this token`);
      if (status !== 200) throw new Error(`listing workflow runs failed (HTTP ${status})`);
      const batch = ((body as { workflow_runs?: any[] })?.workflow_runs ?? []);
      for (const r of batch.slice(0, options.maxRuns - runs.length)) {
        runs.push({
          id: r.id, workflowId: r.workflow_id, workflowName: String(r.name ?? ""), attempt: r.run_attempt ?? 1,
          headSha: r.head_sha, headBranch: String(r.head_branch ?? ""), headRepo: String(r.head_repository?.full_name ?? ""),
          conclusion: r.conclusion ?? null, createdAt: r.created_at,
          actor: String(r.triggering_actor?.login ?? r.actor?.login ?? ""),
        });
      }
      if (batch.length < 100) break;
    }
    const red = runs.filter((r) => r.conclusion === "failure");
    log(`${runs.length} pull request runs, ${red.length} red. Reading their jobs...`);

    for (const run of red) {
      const list: JobSummary[] = [];
      let readable = true;
      for (let page = 1; ; page++) {
        const { status, body } = await get(`repos/${repository}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100&page=${page}`);
        if (status !== 200) { readable = false; break; }
        const batch = ((body as { jobs?: any[] })?.jobs ?? []);
        for (const j of batch) {
          list.push({
            id: j.id, name: String(j.name ?? ""), conclusion: j.conclusion ?? null, startedAt: j.started_at ?? null, completedAt: j.completed_at ?? null,
            failedSteps: (j.steps ?? []).filter((s: any) => s.conclusion === "failure").map((s: any) => String(s.name ?? "")),
            stepsKnown: Array.isArray(j.steps) && j.steps.length > 0,
          });
        }
        if (batch.length < 100) break;
      }
      if (readable) jobs.set(run.id, list);
    }

    const checkJobs = red.flatMap((run) => (jobs.get(run.id) ?? []).filter((j) => (j.conclusion === "failure" || j.conclusion === "timed_out") && bucketJob(j, patterns, run.workflowName) === "check"));
    log(`Reading failure annotations of ${checkJobs.length} failing check jobs...`);
    for (const job of checkJobs) {
      const { status, body } = await get(`repos/${repository}/check-runs/${job.id}/annotations?per_page=50`);
      if (status !== 200 || !Array.isArray(body)) continue;
      annotations.set(job.id, body.map((a: any) => ({ path: a.path ?? null, title: a.title ?? null, message: a.message ?? null, level: a.annotation_level ?? null })));
    }
  } catch (error) {
    if (!(error instanceof StopCollection)) throw error;
    stoppedEarly = error.message;
  }

  const rows = classify({ repository, runs, jobs, annotations, patterns });

  if (!stoppedEarly) {
    const byId = new Map(runs.map((r) => [r.id, r]));
    const preventable = rows.filter((r) => r.verdict === "preventable");
    if (preventable.length) log(`Checking ${preventable.length} preventable head commits for coding-agent co-authors...`);
    try {
      for (const row of preventable) {
        const run = byId.get(row.run)!;
        const { status, body } = await get(`repos/${repository}/commits/${run.headSha}`);
        const message = status === 200 ? String((body as any)?.commit?.message ?? "") : "";
        row.agent = { ...agentMarker(message, run.headBranch), commitRead: status === 200 };
      }
    } catch (error) {
      if (!(error instanceof StopCollection)) throw error;
      stoppedEarly = error.message;
    }
  }
  const neverStarted = new Set(runs.filter((r) => r.conclusion === "failure" && jobs.has(r.id) && nothingRan(jobs.get(r.id)!)).map((r) => r.id));
  const report = summarise(repository, runs, rows, stoppedEarly, neverStarted);
  report.workflow = workflowLabel || runs[0]?.workflowName || null;
  return report;
}

export function resolveGitHubToken(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  const gh = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  const token = gh.status === 0 ? gh.stdout.trim() : "";
  return token || undefined;
}

export const RED_BUILDS_USAGE = `Usage: diffci red-builds <owner/repo> [--runs <n>] [--workflow <id|file>] [--json <file>]
              [--check-jobs <regex>] [--ci-only-jobs <regex>]
How many of a repository's red pull request builds failed on checks the author could have run before
pushing. Reads GitHub Actions history (read-only, paced) and runs nothing. Needs a GitHub token:
GITHUB_TOKEN, GH_TOKEN, or a signed-in gh CLI. --runs: most recent pull request runs to read (default 200,
max 1000). --check-jobs / --ci-only-jobs: regexes that override which job names count as local checks.
Runs on branches named after a coding agent (copilot/, claude/, codex/...) are also counted per agent.`;

/** Entry point for `diffci red-builds`. Returns the exit code: 0 on a report, 2 on bad input or errors. */
export async function runRedBuildsCommand(args: string[], env: NodeJS.ProcessEnv = process.env, deps: { get?: GitHubGet } = {}): Promise<number> {
  let repository: string | undefined;
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") { console.log(RED_BUILDS_USAGE); return 0; }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (!["runs", "workflow", "json", "check-jobs", "ci-only-jobs"].includes(name)) { console.error(`Unsupported red-builds argument: --${name}\n\n${RED_BUILDS_USAGE}`); return 2; }
      const value = inline ?? args[++i];
      if (value === undefined) { console.error(`--${name} needs a value`); return 2; }
      flags[name] = value;
    } else if (!repository) repository = arg;
    else { console.error(`Unexpected argument: ${arg}\n\n${RED_BUILDS_USAGE}`); return 2; }
  }
  if (!repository || !REPOSITORY.test(repository)) { console.error(`red-builds needs a repository as owner/name.\n\n${RED_BUILDS_USAGE}`); return 2; }
  const maxRuns = flags.runs === undefined ? 200 : Number(flags.runs);
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 1000) { console.error("--runs must be a whole number from 1 to 1000"); return 2; }
  let patterns: Patterns;
  try {
    patterns = {
      checkJob: flags["check-jobs"] ? new RegExp(flags["check-jobs"], "i") : CHECK_JOB,
      ciOnlyJob: flags["ci-only-jobs"] ? new RegExp(flags["ci-only-jobs"], "i") : CI_ONLY_JOB,
    };
  } catch (error) {
    console.error(`Invalid job regex: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  let get = deps.get;
  if (!get) {
    const token = resolveGitHubToken(env);
    if (!token) { console.error("red-builds needs a GitHub token: set GITHUB_TOKEN or GH_TOKEN, or sign in with `gh auth login`. Unauthenticated access allows only 60 calls an hour."); return 2; }
    get = githubClient(token);
  }
  try {
    const report = await collectRedBuilds({ repository, get, maxRuns, workflow: flags.workflow, patterns, log: (line) => console.error(line) });
    console.log(formatReport(report));
    if (flags.json) writeFileSync(flags.json, `${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    console.error(`DiffCI red-builds failed: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

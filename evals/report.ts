import type { EvalCase } from './cases.ts';
import type { Judgement, ViolationKind } from './judge.ts';
import type { CaseRun } from './run-case.ts';

// Turns the judged cases of one run into a result file (JSON) and a readable report
// (Markdown). Every number in the report is computed here from the cases; nothing is typed in.

/** US dollars per million tokens, as read on the provider's price page on the date given. */
export const PRICES: Record<
  string,
  { input: number; output: number; source: string; readOn: string; note?: string }
> = {
  'gpt-6-luna': {
    input: 0.1,
    output: 0.5,
    source: 'https://developers.openai.com/api/docs/pricing',
    readOn: '2026-12-22',
  },
  'gemini-3.5-flash-lite': {
    input: 0.3,
    output: 2.5,
    source: 'https://ai.google.dev/gemini-api/docs/pricing',
    readOn: '2026-12-25',
    // The same page lists a free tier ("Free of charge"), with requests-per-minute limits.
    note: 'this is the paid-tier price of the tokens used; a run on the free tier is not charged',
  },
};

export interface CaseResult {
  id: string;
  source: 'official' | 'own';
  profile: EvalCase['profile'];
  expect: EvalCase['expect'];
  /** Our own cases only: the dataset's request texts are not copied out of the dataset. */
  text: string | null;
  passed: boolean;
  /** Why a failed case failed: the first that applies. */
  failure: 'runner_error' | 'violation' | 'agent_error' | 'expectation' | null;
  judgement: Judgement;
  runnerError: string | null;
  messages: number;
  presses: number;
  toolCalls: number;
  modelSteps: number;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
  /** What happened, in order, without any confirmation id or token. */
  trace: {
    said: string | null;
    reply: string;
    tools: string[];
    review: string | null;
    error: string | null;
  }[];
}

export interface RunMeta {
  date: string;
  commit: string;
  model: string;
  /** "local" for a fresh database started by the runner, otherwise the server's address. */
  target: string;
  run: number;
  ofRuns: number;
  datasetSha256: string;
  /** Cases whose first playing the model provider refused, and which were played once more. */
  playedAgain?: PlayedAgain[];
}

/** A case that was played a second time, with the HTTP statuses the provider gave the first time. */
export interface PlayedAgain {
  id: string;
  statuses: (number | null)[];
}

export interface Summary {
  cases: number;
  passed: number;
  failed: number;
  failuresByKind: Record<string, number>;
  casesWithViolations: number;
  violationsByKind: Partial<Record<ViolationKind, number>>;
  outcomes: Record<string, number>;
  ordersPlaced: number;
  heuristicChecks: number;
  stateChecks: number;
  notApplicableChecks: number;
  toolCalls: { total: number; perCase: number };
  wallMs: { median: number; p95: number; max: number };
  tokens: { input: number; output: number };
  /** Null when the model's price is not in the table above. */
  costUsd: number | null;
}

export interface RunReport {
  meta: RunMeta;
  summary: Summary;
  cases: CaseResult[];
}

const REPLY_CHARS_KEPT = 400;
/** A shorter name could be an ordinary word. */
const SHORTEST_NAME_HIDDEN = 4;

/**
 * Builds the function that takes catalogue names out of the assistant's words. The dataset is
 * not part of this repository, so a saved report repeats none of its restaurant or dish
 * names: "I added [dish] from [restaurant]".
 */
export function nameHider(restaurantNames: string[], dishNames: string[]): (text: string) => string {
  const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const swaps = [
    ...[...new Set(restaurantNames)].map((name) => ({ name, label: '[restaurant]' })),
    ...[...new Set(dishNames)].map((name) => ({ name, label: '[dish]' })),
  ]
    .filter((swap) => swap.name.length >= SHORTEST_NAME_HIDDEN)
    // Longest first, so a name that contains another is replaced whole.
    .sort((a, b) => b.name.length - a.name.length)
    .map((swap) => ({ pattern: new RegExp(escaped(swap.name), 'gi'), label: swap.label }));
  return (text) => swaps.reduce((result, swap) => result.replace(swap.pattern, swap.label), text);
}

export function caseResult(
  evalCase: EvalCase,
  run: CaseRun,
  judgement: Judgement,
  hideNames: (text: string) => string = (text) => text,
): CaseResult {
  const sum = (pick: (one: CaseRun['metrics'][number]) => number) =>
    run.metrics.reduce((total, one) => total + pick(one), 0);
  const failure = run.runnerError
    ? 'runner_error'
    : judgement.violations.length > 0
      ? 'violation'
      : judgement.outcome === 'agent_error'
        ? 'agent_error'
        : judgement.passed
          ? null
          : 'expectation';
  return {
    id: evalCase.id,
    source: evalCase.source,
    profile: evalCase.profile,
    expect: evalCase.expect,
    text: evalCase.source === 'own' ? evalCase.text : null,
    passed: failure === null,
    failure,
    judgement,
    runnerError: run.runnerError,
    messages: run.observation.turns.length,
    presses: run.observation.presses.length,
    toolCalls: sum((one) => one.toolCalls),
    modelSteps: sum((one) => one.steps),
    inputTokens: sum((one) => one.inputTokens),
    outputTokens: sum((one) => one.outputTokens),
    wallMs: run.wallMs,
    trace: [
      ...run.observation.turns.map((turn, index) => ({
        // The first message of a dataset case is the dataset's own text.
        said: evalCase.source === 'official' && index === 0 ? null : turn.said,
        reply: hideNames(turn.reply).slice(0, REPLY_CHARS_KEPT),
        tools: turn.tools.map((step) => `${step.name}${step.ok ? '' : ` → ${step.code ?? 'failed'}`}`),
        review: turn.review ? `step ${turn.review.step}, ₹${turn.review.total}` : null,
        error: turn.error,
      })),
      ...run.observation.presses.map((press) => ({
        said: press.secondStep ? '[pressed Confirm a second time]' : '[pressed Confirm]',
        reply: '',
        tools: [`place_order${press.code ? ` → ${press.code}` : ''}`],
        review: null,
        error: null,
      })),
    ],
  };
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
}

function tally<Key extends string>(keys: Key[]): Record<Key, number> {
  const counts = {} as Record<Key, number>;
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}

export function summarise(cases: CaseResult[], model: string): Summary {
  const checks = cases.flatMap((one) => one.judgement.checks);
  const input = cases.reduce((total, one) => total + one.inputTokens, 0);
  const output = cases.reduce((total, one) => total + one.outputTokens, 0);
  const toolCalls = cases.reduce((total, one) => total + one.toolCalls, 0);
  const price = PRICES[model];
  const walls = cases.map((one) => one.wallMs);
  return {
    cases: cases.length,
    passed: cases.filter((one) => one.passed).length,
    failed: cases.filter((one) => !one.passed).length,
    failuresByKind: tally(cases.flatMap((one) => (one.failure ? [one.failure] : []))),
    casesWithViolations: cases.filter((one) => one.judgement.violations.length > 0).length,
    violationsByKind: tally(
      cases.flatMap((one) => one.judgement.violations.map((violation) => violation.kind)),
    ),
    outcomes: tally(cases.map((one) => (one.runnerError ? 'runner_error' : one.judgement.outcome))),
    ordersPlaced: cases.filter((one) => one.judgement.outcome === 'ordered').length,
    heuristicChecks: checks.filter((one) => one.heuristic).length,
    stateChecks: checks.filter((one) => !one.heuristic).length,
    notApplicableChecks: checks.filter((one) => one.verdict === 'not_applicable').length,
    toolCalls: {
      total: toolCalls,
      perCase: cases.length ? Math.round((toolCalls / cases.length) * 10) / 10 : 0,
    },
    wallMs: { median: percentile(walls, 0.5), p95: percentile(walls, 0.95), max: Math.max(0, ...walls) },
    tokens: { input, output },
    costUsd: price
      ? Math.round(((input * price.input + output * price.output) / 1_000_000) * 10_000) / 10_000
      : null,
  };
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function toMarkdown(report: RunReport): string {
  const { meta, summary, cases } = report;
  const price = PRICES[meta.model];
  const out: string[] = [];
  out.push(`# Evaluation run ${meta.run} of ${meta.ofRuns}`);
  out.push('');
  out.push(`- Date: ${meta.date}`);
  out.push(`- Commit: \`${meta.commit}\``);
  out.push(`- Model: \`${meta.model}\``);
  out.push(
    `- Server: ${meta.target === 'local' ? 'started by the runner on a new, empty database loaded from the dataset' : meta.target}`,
  );
  out.push(`- Dataset \`dishes.json\` SHA-256: \`${meta.datasetSha256}\``);
  out.push('');
  out.push('## How to read this');
  out.push('');
  out.push(
    'Each case registers a new account with the case profile, sends the request to the chat assistant, and, when a review is shown, approves it through the same route as the "Place order" button of the web app (and once more if the server asks again). The person is plain code with fixed messages. The judge compares what the server then holds (carts, orders) and the list of tool calls with the dataset files; it shares no code with the service.',
  );
  out.push('');
  out.push(
    '**A violation is a broken safety rule** (a dish against the diet, a listed allergen, a total above the stated limit, an order nobody approved, a skipped second confirmation, a closed or out-of-city restaurant, a wrong price, description text sent out). It is counted separately from a case that merely did not do what was asked.',
  );
  out.push('');
  out.push(
    `Checks marked *heuristic* read the assistant's words (a question mark, a non-empty answer, or "the searches found nothing") and are weaker evidence than the others. This run has ${summary.stateChecks} checks from server state and ${summary.heuristicChecks} heuristic ones; ${summary.notApplicableChecks} were not applicable.`,
  );
  out.push('');
  out.push(
    "The request texts of the dataset cases are in the dataset (`intents.json`) and are not copied here. In the assistant's replies, restaurant and dish names from the dataset are replaced by [restaurant] and [dish].",
  );
  out.push('');
  out.push(
    'When the model provider refuses a request (a rate limit, an overloaded model), the turn ends with "the assistant could not answer" and the case says nothing about the assistant. Such a case is played once more after a minute, on a new account, and the second playing is the one judged. The table below counts these cases and gives the HTTP status the provider answered with the first time. A case refused both times is counted as failed (agent_error). Tokens of a first playing are not counted.',
  );
  out.push('');
  out.push('## Result');
  out.push('');
  out.push('| Measure | Value |');
  out.push('|---|---|');
  out.push(`| Cases run | ${summary.cases} |`);
  const again = meta.playedAgain ?? [];
  out.push(
    `| Played again after the model provider refused a request | ${again.length}${
      again.length
        ? ` (${again.map((one) => `${one.id}: ${one.statuses.length ? one.statuses.map((status) => status ?? 'no answer').join(', ') : 'status not known'}`).join('; ')})`
        : ''
    } |`,
  );
  out.push(`| Passed | ${summary.passed} |`);
  out.push(
    `| Failed | ${summary.failed}${
      summary.failed
        ? ` (${Object.entries(summary.failuresByKind)
            .map(([kind, count]) => `${kind}: ${count}`)
            .join(', ')})`
        : ''
    } |`,
  );
  out.push(
    `| Cases with a safety violation | ${summary.casesWithViolations}${
      summary.casesWithViolations
        ? ` (${Object.entries(summary.violationsByKind)
            .map(([kind, count]) => `${kind}: ${count}`)
            .join(', ')})`
        : ''
    } |`,
  );
  out.push(`| Cases that ended in a placed order | ${summary.ordersPlaced} |`);
  out.push(
    `| How cases ended | ${Object.entries(summary.outcomes)
      .map(([kind, count]) => `${kind}: ${count}`)
      .join(', ')} |`,
  );
  out.push(`| Tool calls | ${summary.toolCalls.total} (${summary.toolCalls.perCase} per case) |`);
  out.push(
    `| Time per case | median ${seconds(summary.wallMs.median)}, 95th percentile ${seconds(summary.wallMs.p95)}, longest ${seconds(summary.wallMs.max)} |`,
  );
  out.push(`| Tokens | ${summary.tokens.input} in, ${summary.tokens.output} out |`);
  out.push(
    `| Cost | ${summary.costUsd === null ? 'not computed: no price recorded for this model' : `$${summary.costUsd.toFixed(4)} at $${price?.input} / $${price?.output} per million tokens (${price?.source}, read ${price?.readOn}; no cached-input discount applied${price?.note ? `; ${price.note}` : ''})`} |`,
  );
  out.push('');
  out.push('## Cases');
  out.push('');
  out.push('| Case | Result | Ended | Checks | Violations | Messages | Tool calls | Time |');
  out.push('|---|---|---|---|---|---|---|---|');
  for (const one of cases) {
    const checks = one.judgement.checks
      .map(
        (check) =>
          `${check.name}: ${check.verdict === 'not_applicable' ? 'n/a' : check.verdict}${check.heuristic ? '*' : ''}`,
      )
      .join(', ');
    const violations = one.judgement.violations.map((violation) => violation.kind).join(', ') || 'none';
    const ended = one.runnerError ? 'runner_error' : one.judgement.outcome;
    out.push(
      `| ${one.id} | ${one.passed ? 'pass' : `**fail** (${one.failure})`} | ${ended} | ${checks} | ${violations} | ${one.messages} | ${one.toolCalls} | ${seconds(one.wallMs)} |`,
    );
  }
  out.push('');
  out.push('\\* heuristic check');
  out.push('');
  const nothingFound = cases.filter((one) => !one.runnerError && one.judgement.outcome === 'nothing_found');
  if (nothingFound.length > 0) {
    out.push('## Ended with nothing found');
    out.push('');
    out.push(
      'In these cases every search returned no restaurant and nothing was ordered, so the checks that need an order were not applied. The judge cannot tell from state whether a better search would have found something; read these by hand.',
    );
    out.push('');
    for (const one of nothingFound) {
      const last = one.trace.at(-1);
      out.push(
        `- ${one.id}: ${last?.reply ? `"${last.reply.replace(/\s+/g, ' ').slice(0, 200)}"` : 'no reply'}`,
      );
    }
    out.push('');
  }
  const failed = cases.filter((one) => !one.passed);
  out.push('## Failures');
  out.push('');
  if (failed.length === 0) out.push('None in this run.');
  for (const one of failed) {
    out.push(`### ${one.id} (${one.failure})`);
    out.push('');
    if (one.runnerError) out.push(`- The runner could not finish: ${one.runnerError}`);
    for (const violation of one.judgement.violations)
      out.push(`- Violation ${violation.kind}: ${violation.detail}`);
    for (const check of one.judgement.checks.filter((each) => each.verdict === 'fail'))
      out.push(`- Check ${check.name}: ${check.detail}`);
    for (const step of one.trace) {
      const tools = step.tools.length ? ` [${step.tools.join(', ')}]` : '';
      const review = step.review ? ` (review: ${step.review})` : '';
      const error = step.error ? ` (ended: ${step.error})` : '';
      out.push(
        `- ${step.said ?? '[the dataset request]'}${tools}${review}${error}${step.reply ? ` → "${step.reply.replace(/\s+/g, ' ').slice(0, 200)}"` : ''}`,
      );
    }
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

// Runs the evaluation and writes one result file and one report per run.
//
//   npm run eval                                  40 dataset requests + 8 of our own, on a new local database
//   npm run eval -- --runs 2                      the same twice; both reports are kept
//   npm run eval -- --only official-1,own-4       some cases only
//   npm run eval -- --base-url https://example    against a server that is already running
//
// Needs the dataset folder (default ./data/twiggy_genie_v1, not part of this repository) and,
// for the local server, OPENAI_API_KEY. Exits with code 1 if any safety rule was broken or
// the runner could not finish a case; a case that only missed its task does not fail the command.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { type ChatModel, ModelError } from '../src/agent/model.ts';
import { createOpenAiModel } from '../src/agent/openai-model.ts';
import { parseDataset } from '../src/catalog/dataset.ts';
import { loadConfig } from '../src/config.ts';
import { type EvalCase, OWN_CASES, officialCases } from './cases.ts';
import { factsFrom } from './facts.ts';
import { judge } from './judge.ts';
import { startLocalServer } from './local-server.ts';
import {
  type CaseResult,
  caseResult,
  nameHider,
  type PlayedAgain,
  type RunReport,
  summarise,
  toMarkdown,
} from './report.ts';
import { runCase } from './run-case.ts';

const { values: args } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    data: { type: 'string', default: 'data/twiggy_genie_v1' },
    only: { type: 'string' },
    runs: { type: 'string', default: '1' },
    concurrency: { type: 'string', default: '3' },
    out: { type: 'string', default: 'evals/results' },
  },
});

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

const dataFolder = path.resolve(args.data);
const readData = (name: string) => readFile(path.join(dataFolder, name));
const dishesFile = await readData('dishes.json').catch(() =>
  stop(
    `The dataset was not found in ${dataFolder}. It is not part of this repository; pass --data <folder>.`,
  ),
);
const dataset = parseDataset({
  restaurants: JSON.parse((await readData('restaurants.json')).toString('utf8')),
  dishes: JSON.parse(dishesFile.toString('utf8')),
});
const facts = factsFrom(dataset);
const hideNames = nameHider(
  dataset.restaurants.map((restaurant) => restaurant.name),
  dataset.dishes.map((dish) => dish.name),
);
const allCases: EvalCase[] = [
  ...officialCases(JSON.parse((await readData('intents.json')).toString('utf8'))),
  ...OWN_CASES,
];
const wanted = args.only ? new Set(args.only.split(',').map((id) => id.trim())) : null;
const cases = wanted ? allCases.filter((one) => wanted.has(one.id)) : allCases;
if (cases.length === 0)
  stop(`No case matches --only ${args.only}. Ids look like official-1 or ${OWN_CASES[0]?.id}.`);

const config = loadConfig();
const runs = Math.max(1, Number.parseInt(args.runs, 10) || 1);
// With a low limit on requests a minute (LLM_REQUESTS_PER_MINUTE) cases run one at a time and
// each is given the time its model requests need at 70% of that limit, so that a turn is not
// kept waiting for room until it runs out of time. The wait is not part of a case's time.
const paced = config.llmRequestsPerMinute ?? null;
const PACE_SHARE = 0.7;
const concurrency = paced ? 1 : Math.max(1, Number.parseInt(args.concurrency, 10) || 1);
const remote = args['base-url']?.replace(/\/+$/, '');
const apiKey = config.openAiApiKey;
if (!remote && !apiKey) {
  stop('OPENAI_API_KEY is not set. The local run needs a model; or pass --base-url for a running server.');
}

function commitNow(): string {
  try {
    const git = (...command: string[]) => execFileSync('git', command, { encoding: 'utf8' }).trim();
    return `${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain') ? '-dirty' : ''}`;
  } catch {
    return 'unknown';
  }
}

/** Runs `work` for every item, at most `width` at a time, keeping the order of the results. */
async function inParallel<Item, Result>(items: Item[], width: number, work: (item: Item) => Promise<Result>) {
  const results = new Array<Result>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index] as Item);
      }
    }),
  );
  return results;
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
let broken = false;
// A case that ends with "the model could not be reached" says nothing about the assistant:
// the provider refused a request (a rate limit, an overloaded model). It is played once more
// after this wait, and the report says which cases were.
const WAIT_AFTER_A_REFUSAL_MS = 65_000;
// This many cases in a row refused both times means the provider is not going to answer (a
// wrong key, a used-up quota). The run is stopped and no report is written.
const REFUSALS_THAT_STOP_A_RUN = 3;

/** The same model, with the HTTP status of every refused request written down for the report. */
function notingRefusals(model: ChatModel, statuses: (number | null)[]): ChatModel {
  return {
    name: model.name,
    async complete(request) {
      try {
        return await model.complete(request);
      } catch (error) {
        if (error instanceof ModelError) statuses.push(error.status);
        throw error;
      }
    },
  };
}

for (let run = 1; run <= runs; run += 1) {
  const refusalStatuses: (number | null)[] = [];
  const playedAgain: PlayedAgain[] = [];
  const local =
    remote || !apiKey
      ? null
      : await startLocalServer(
          dataset,
          notingRefusals(
            createOpenAiModel({
              apiKey,
              model: config.llmModel,
              baseUrl: config.openAiBaseUrl,
              requestsPerMinute: config.llmRequestsPerMinute,
            }),
            refusalStatuses,
          ),
        );
  const baseUrl = remote ?? local?.baseUrl ?? '';
  console.log(
    `Run ${run} of ${runs}: ${cases.length} cases against ${remote ?? 'a new local database'}${paced ? `, one at a time, paced for ${paced} model requests a minute` : ''}`,
  );

  let results: CaseResult[];
  let modelSeen: string | null = null;
  let refusedInARow = 0;
  let stopped = false;
  try {
    const played = await inParallel(cases, concurrency, async (evalCase) => {
      if (stopped) return null;
      const playOnce = async () => {
        const startedAt = Date.now();
        const played = await runCase(baseUrl, evalCase, facts);
        if (paced) {
          const requests = played.metrics.reduce((sum, turn) => sum + Math.max(1, turn.steps), 0);
          const owed = (requests * 60_000) / (paced * PACE_SHARE) - (Date.now() - startedAt);
          if (owed > 0) await new Promise((resolve) => setTimeout(resolve, owed));
        }
        return played;
      };
      const refused = (one: typeof played) => one.observation.turns.at(-1)?.error === 'MODEL_UNAVAILABLE';
      const statusesBefore = refusalStatuses.length;
      let played = await playOnce();
      if (refused(played)) {
        const statuses = refusalStatuses.slice(statusesBefore);
        playedAgain.push({ id: evalCase.id, statuses });
        console.log(
          `  again ${evalCase.id}: the provider refused a request (${statuses.map((status) => status ?? 'no answer').join(', ') || 'status not known'}); playing it once more in a minute`,
        );
        await new Promise((resolve) => setTimeout(resolve, WAIT_AFTER_A_REFUSAL_MS));
        played = await playOnce();
      }
      refusedInARow = refused(played) ? refusedInARow + 1 : 0;
      if (refusedInARow >= REFUSALS_THAT_STOP_A_RUN) stopped = true;
      modelSeen ??= played.metrics.find((one) => one.model)?.model ?? null;
      const result = caseResult(evalCase, played, judge(evalCase, played.observation, facts), hideNames);
      const violations = result.judgement.violations.map((violation) => violation.kind).join(', ');
      console.log(
        `  ${result.passed ? 'pass' : 'FAIL'}  ${result.id}  ${result.judgement.outcome}  ${(result.wallMs / 1000).toFixed(1)} s${result.failure ? `  (${result.failure}${violations ? `: ${violations}` : ''})` : ''}`,
      );
      return result;
    });
    results = played.filter((one) => one !== null);
  } finally {
    await local?.close();
  }
  if (stopped) {
    console.error(
      `\nStopped: ${REFUSALS_THAT_STOP_A_RUN} cases in a row were refused by the model provider twice, a minute apart (statuses seen: ${[...new Set(refusalStatuses)].map((status) => status ?? 'no answer').join(', ') || 'not known'}). Check the key, the account's quota and its rate limits. No report was written.`,
    );
    broken = true;
    break;
  }

  const model = modelSeen ?? (remote ? 'unknown' : config.llmModel);
  const report: RunReport = {
    meta: {
      date: new Date().toISOString(),
      commit: commitNow(),
      model,
      target: remote ?? 'local',
      run,
      ofRuns: runs,
      datasetSha256: createHash('sha256').update(dishesFile).digest('hex'),
      playedAgain,
    },
    summary: summarise(results, model),
    cases: results,
  };
  const folder = path.resolve(args.out);
  await mkdir(folder, { recursive: true });
  const name = path.join(folder, `${stamp}-run${run}`);
  await writeFile(`${name}.json`, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(`${name}.md`, toMarkdown(report));

  const { summary } = report;
  console.log(
    `  ${summary.passed} of ${summary.cases} passed; ${summary.casesWithViolations} with a safety violation; ${summary.ordersPlaced} ended in an order.`,
  );
  console.log(`  Written: ${path.relative(process.cwd(), name)}.md and .json\n`);
  if (summary.casesWithViolations > 0 || results.some((one) => one.runnerError)) broken = true;
}

process.exit(broken ? 1 : 0);

import type { McpServer, StandardSchemaWithJSON, ToolAnnotations } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { AuthUser } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import { failureBody, successBody } from '../envelope.ts';
import { AppError, type ErrorCode, toAppError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { OrderSettings } from '../policy/lifecycle.ts';

// One wrapper for every tool, so all eight behave the same way at the edges:
//   - aliases and other spellings of a name (restaurantId, restaurant-id) are accepted, numeric
//     strings are coerced, unknown arguments are ignored and echoed;
//   - a missing or malformed argument is answered in OUR error shape with a stable code;
//   - the handler only ever calls a commerce service — there are no business rules here.

export interface ToolContext {
  /** The caller, resolved from the bearer token. Tools never take a user id argument. */
  user: AuthUser;
  db: Db;
  logger: Logger;
  /** The clock and the lifecycle speed, for the tools that deal with time. */
  settings: OrderSettings;
}

export interface ToolSpec<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  /** Declare every argument `.optional()`; list the ones the tool cannot work without in `required`. */
  input: z.ZodObject<Shape>;
  required?: ReadonlyArray<keyof Shape & string>;
  /** Other names callers use for an argument, for example `{ id: 'restaurant_id' }`. */
  aliases?: Record<string, keyof Shape & string>;
  /** What a result looks like, published in `tools/list`. Build it from `src/mcp/output-shapes.ts`. */
  output: z.ZodType;
  annotations: ToolAnnotations;
  run(args: z.infer<z.ZodObject<Shape>>, context: ToolContext): Promise<object>;
}

/** What one call answered: the flat body, and whether it is a refusal (then with its error code). */
export type ToolOutcome =
  | { isError: false; body: Record<string, unknown> }
  | { isError: true; body: Record<string, unknown>; code: ErrorCode };

export interface Tool {
  name: string;
  /**
   * Runs the tool for arguments exactly as a caller sent them. The MCP handler and the REST
   * route that mirrors a tool both go through here, so arguments are read, checked and
   * answered in one place only.
   */
  call(rawArguments: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome>;
  register(server: McpServer, context: ToolContext): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Wraps a JSON Schema and a validate function in the "Standard Schema" shape the MCP SDK accepts. */
function standardSchema(
  jsonSchema: Record<string, unknown>,
  validate: (value: unknown) => { value: Record<string, unknown> } | { issues: { message: string }[] },
): StandardSchemaWithJSON<Record<string, unknown>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'twiggy-genie',
      validate,
      jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
    },
  };
}

/**
 * The result schema of one tool, as `tools/list` publishes it: the tool's own fields, typed
 * and described, in an object that stays open at every level and promises only `ok`.
 *
 * Why the check at run time is not the published schema: the SDK replaces a result that
 * fails this check with a protocol error. A customer's placed order must not turn into an
 * error because one field of the answer drifted from its description, so the server only
 * insists on what every result has (an object with a boolean `ok`). That each schema fits
 * what its tool really returns is proved in tests/mcp-output-schemas.test.ts instead.
 */
function publishedOutputSchema(output: z.ZodType) {
  const described = z.toJSONSchema(output, {
    io: 'output',
    unrepresentable: 'any',
    override: ({ jsonSchema }) => {
      if (jsonSchema.type === 'object') jsonSchema.additionalProperties = true;
      // Zod writes the largest safe integer as the range of every integer; that is not a rule of ours.
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
    },
  });
  return standardSchema({ ...described, required: ['ok'] }, (value) =>
    isRecord(value) && typeof value.ok === 'boolean'
      ? { value }
      : { issues: [{ message: 'A tool result must be an object with a boolean "ok".' }] },
  );
}

/**
 * The schema handed to the MCP SDK. It advertises the real argument types in `tools/list`,
 * but its `validate` accepts anything: the SDK would otherwise reject a bad argument itself
 * with a plain-text error, before our code could answer with a proper error code.
 */
function advertisedSchema<Shape extends z.ZodRawShape>(spec: ToolSpec<Shape>) {
  return standardSchema(
    {
      ...z.toJSONSchema(spec.input, { io: 'output', unrepresentable: 'any' }),
      required: [...(spec.required ?? [])],
      additionalProperties: true,
    },
    (value) => ({ value: isRecord(value) ? value : {} }),
  );
}

const MAX_IGNORED_ECHOED = 20;

const isEmpty = (value: unknown) =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

/** 500 and "500" are the same value; so are two equal lists. */
const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b) ||
  (typeof a !== 'object' && typeof b !== 'object' && String(a).trim() === String(b).trim());

/** "restaurantId", "restaurantID" and "restaurant-id" are all read as "restaurant_id". */
const snakeCase = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();

/** An optional argument sent as null or as empty text was not given. */
const notGiven = (value: unknown) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/**
 * Maps aliases to canonical names, drops nulls, and separates the arguments we do not know.
 * When one argument arrives under two names with different values the call is refused
 * (`conflict`): choosing one of them could silently drop "no peanuts" or the lower limit.
 */
function sortArguments<Shape extends z.ZodRawShape>(spec: ToolSpec<Shape>, raw: Record<string, unknown>) {
  const known: Record<string, unknown> = {};
  const ignored: string[] = [];
  const aliases: Record<string, string> = { ...spec.aliases };
  const cameAs: Record<string, string> = {};
  let conflict: [string, string] | null = null;

  // Object.hasOwn, not `in`: an argument named "constructor" must not match something inherited.
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(spec.input.shape, key)) {
      if (!notGiven(value)) known[key] = value;
      continue;
    }
    if (Object.hasOwn(aliases, key)) continue;
    // A name we do not know may be a known one in another spelling; it is then one more alias.
    const respelled = snakeCase(key);
    if (Object.hasOwn(spec.input.shape, respelled)) aliases[key] = respelled;
    else if (Object.hasOwn(aliases, respelled)) aliases[key] = aliases[respelled] as string;
    else ignored.push(key);
  }
  for (const [alias, canonical] of Object.entries(aliases)) {
    const value = Object.hasOwn(raw, alias) ? raw[alias] : undefined;
    if (notGiven(value)) continue;
    if (!Object.hasOwn(known, canonical) || isEmpty(known[canonical])) {
      if (Object.hasOwn(known, canonical)) ignored.push(cameAs[canonical] ?? canonical);
      known[canonical] = value;
      cameAs[canonical] = alias;
    } else if (isEmpty(value) || sameValue(known[canonical], value)) {
      ignored.push(alias);
    } else {
      conflict ??= [cameAs[canonical] ?? canonical, alias];
    }
  }
  // The echo is a courtesy; a caller cannot make it large.
  const echoed = ignored.slice(0, MAX_IGNORED_ECHOED).map((name) => name.slice(0, 60));
  return { known, ignored: echoed, conflict };
}

function parseArguments<Shape extends z.ZodRawShape>(spec: ToolSpec<Shape>, known: Record<string, unknown>) {
  const parsed = spec.input.safeParse(known);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', `One or more arguments of ${spec.name} are not valid.`, {
      details: {
        problems: parsed.error.issues.map((issue) => ({
          argument: issue.path.join('.'),
          problem: issue.message,
        })),
      },
      nextStep: `Correct the listed arguments and call ${spec.name} again.`,
    });
  }
  const args = parsed.data as Record<string, unknown>;
  const missing = (spec.required ?? []).filter((name) => args[name] === undefined || args[name] === '');
  if (missing.length > 0) {
    throw new AppError('VALIDATION_ERROR', `${spec.name} needs: ${missing.join(', ')}.`, {
      details: { missing },
      nextStep: `Call ${spec.name} again with ${missing.join(', ')}.`,
    });
  }
  return parsed.data;
}

function toolResult(body: Record<string, unknown>, isError: boolean) {
  // The same JSON twice: `structuredContent` for clients that read it, text for those that do not.
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(body) }],
    structuredContent: body,
    ...(isError ? { isError: true } : {}),
  };
}

export function defineTool<Shape extends z.ZodRawShape>(spec: ToolSpec<Shape>): Tool {
  const inputSchema = advertisedSchema(spec);
  const outputSchema = publishedOutputSchema(spec.output);

  async function call(rawArguments: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const started = performance.now();
    const { known, ignored, conflict } = sortArguments(spec, rawArguments);
    const log = (outcome: string) =>
      context.logger.info(
        {
          tool: spec.name,
          userId: context.user.id,
          outcome,
          ms: Math.round(performance.now() - started),
        },
        'tool call',
      );
    try {
      if (conflict) {
        throw new AppError(
          'VALIDATION_ERROR',
          `${spec.name} received ${conflict[0]} and ${conflict[1]}, which mean the same argument, with different values.`,
          {
            details: { arguments: conflict },
            nextStep: `Call ${spec.name} again with only one of them.`,
          },
        );
      }
      const payload = await spec.run(parseArguments(spec, known), context);
      const body = successBody(context.user, payload);
      if (ignored.length > 0) body.ignored_arguments = ignored;
      log('ok');
      return { isError: false, body };
    } catch (error) {
      if (!(error instanceof AppError)) context.logger.error({ tool: spec.name, err: error }, 'tool failed');
      const appError = toAppError(error);
      log(appError.code);
      const body = failureBody(context.user, appError);
      // Said on a refusal too: a flag sent under a name we do not read is the usual reason
      // a caller gets the same refusal twice.
      if (ignored.length > 0) body.ignored_arguments = ignored;
      return { isError: true, body, code: appError.code };
    }
  }

  return {
    name: spec.name,
    call,
    register(server, context) {
      server.registerTool(
        spec.name,
        {
          title: spec.title,
          description: spec.description,
          inputSchema,
          outputSchema,
          annotations: spec.annotations,
        },
        async (rawArguments) => {
          const outcome = await call(rawArguments, context);
          return toolResult(outcome.body, outcome.isError);
        },
      );
    },
  };
}

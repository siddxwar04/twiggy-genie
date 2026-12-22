import type { McpServer, StandardSchemaWithJSON, ToolAnnotations } from '@modelcontextprotocol/server';
import * as z from 'zod';

import type { AuthUser } from '../auth/tokens.ts';
import type { Db } from '../db/client.ts';
import { failureBody, successBody } from '../envelope.ts';
import { AppError, toAppError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { OrderSettings } from '../policy/lifecycle.ts';

// One wrapper for every tool, so all eight behave the same way at the edges:
//   - aliases are accepted, numeric strings are coerced, unknown arguments are ignored and echoed;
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
  annotations: ToolAnnotations;
  run(args: z.infer<z.ZodObject<Shape>>, context: ToolContext): Promise<object>;
}

export interface Tool {
  name: string;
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
 * One open result schema for all tools: only `ok` is promised. A strict per-tool schema
 * would make the SDK replace a real success with an error if a single field drifted.
 */
const outputSchema = standardSchema(
  {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: true,
  },
  (value) =>
    isRecord(value) && typeof value.ok === 'boolean'
      ? { value }
      : { issues: [{ message: 'A tool result must be an object with a boolean "ok".' }] },
);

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

/** Maps aliases to canonical names, drops nulls, and separates the arguments we do not know. */
function sortArguments<Shape extends z.ZodRawShape>(spec: ToolSpec<Shape>, raw: Record<string, unknown>) {
  const known: Record<string, unknown> = {};
  const ignored: string[] = [];
  const aliases: Record<string, string> = spec.aliases ?? {};

  // Object.hasOwn, not `in`: an argument named "constructor" must not match something inherited.
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(spec.input.shape, key)) {
      if (value !== null) known[key] = value;
    } else if (!Object.hasOwn(aliases, key)) {
      ignored.push(key);
    }
  }
  for (const [alias, canonical] of Object.entries(aliases)) {
    const value = Object.hasOwn(raw, alias) ? raw[alias] : undefined;
    if (value === undefined || value === null) continue;
    if (Object.hasOwn(known, canonical)) ignored.push(alias);
    else known[canonical] = value;
  }
  return { known, ignored };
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

  return {
    name: spec.name,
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
          const started = performance.now();
          const { known, ignored } = sortArguments(spec, rawArguments);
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
            const payload = await spec.run(parseArguments(spec, known), context);
            const body = successBody(context.user, payload);
            if (ignored.length > 0) body.ignored_arguments = ignored;
            log('ok');
            return toolResult(body, false);
          } catch (error) {
            if (!(error instanceof AppError))
              context.logger.error({ tool: spec.name, err: error }, 'tool failed');
            const appError = toAppError(error);
            log(appError.code);
            return toolResult(failureBody(context.user, appError), true);
          }
        },
      );
    },
  };
}

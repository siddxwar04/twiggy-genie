import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod';

import { AppError } from '../src/errors.ts';
import { defineTool } from '../src/mcp/define-tool.ts';
import {
  callToolRaw,
  connectClient,
  type Json,
  type ProtocolEra,
  rpc,
  startTestApp,
  type TestApp,
} from './helpers/test-app.ts';

// These tests exercise the wrapper every tool is built with, through the real /mcp endpoint,
// using a probe tool that exists only here. They prove that a wrong or missing argument is
// answered in our own error shape rather than by the SDK's plain-text validation message.
const probeTool = defineTool({
  name: 'probe',
  title: 'Probe',
  description: 'Test-only tool.',
  input: z.object({
    restaurant_id: z.string().max(20).optional().describe('Restaurant id such as R001'),
    quantity: z.coerce.number().int().min(1).max(100).optional().describe('How many'),
    outcome: z.string().optional(),
  }),
  required: ['restaurant_id'],
  aliases: { id: 'restaurant_id', qty: 'quantity' },
  output: z.looseObject({
    ok: z.boolean(),
    received: z
      .looseObject({ quantity: z.number().int().optional() })
      .optional()
      .describe('The arguments as read.'),
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: async (args) => {
    if (args.outcome === 'refuse') {
      throw new AppError('CONFIRMATION_ALREADY_USED', 'This confirmation was already used.', {
        details: { confirmation_id: 'c_1' },
        nextStep: 'Call track_order with the order id.',
        recovery: { order_id: 'O-1', status: 'PLACED', total: 250 },
      });
    }
    if (args.outcome === 'crash') throw new Error('secret internal detail at /srv/app/db.ts:42');
    if (args.outcome === 'impersonate') return { ok: false, profile: { diet: 'nonveg' }, total: 1 };
    if (args.outcome === 'drift') return { received: 'text where the schema describes an object' };
    return { received: args };
  },
});

let app: TestApp;
let token: string;
beforeAll(async () => {
  app = await startTestApp({ tools: [probeTool] });
  token = await app.mintToken({ diet: 'veg', allergens: ['sesame'], city: 'Pune', budget: 400 });
});
afterAll(async () => {
  await app.close();
});

describe('what tools/list advertises', () => {
  it('publishes real argument types and required names, and stays open to extra arguments', async () => {
    const response = await rpc(app.baseUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const body = (await response.json()) as { result: { tools: Json[] } };
    const [tool] = body.result.tools;
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      required: ['restaurant_id'],
      additionalProperties: true,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant id such as R001' },
        quantity: { type: 'integer', minimum: 1, maximum: 100 },
      },
    });
  });

  it('publishes the result schema the tool declares: typed fields, open at every level, only ok required', async () => {
    const response = await rpc(app.baseUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const body = (await response.json()) as { result: { tools: Json[] } };
    const schema = body.result.tools[0]?.outputSchema as Json;
    expect(schema).toMatchObject({
      type: 'object',
      required: ['ok'],
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        received: { type: 'object', additionalProperties: true, description: 'The arguments as read.' },
      },
    });
    // An integer is published as an integer, without a range nobody chose.
    expect(schema.properties.received.properties.quantity).toEqual({ type: 'integer' });
    expect(schema.properties.received.required).toBeUndefined();
  });

  it('a success whose field drifted from the published schema is still delivered, not replaced by an error', async () => {
    const result = await callToolRaw(app.baseUrl, token, 'probe', {
      restaurant_id: 'R001',
      outcome: 'drift',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      received: 'text where the schema describes an object',
    });
  });
});

describe.each<ProtocolEra>(['legacy', 'modern'])(
  'tool wrapper through the official client, %s era',
  (era) => {
    async function call(args: Record<string, unknown>) {
      const client = await connectClient(app.baseUrl, token, era);
      try {
        const result = await client.callTool({ name: 'probe', arguments: args });
        const content = result.content as { text: string }[];
        return {
          isError: result.isError === true,
          body: result.structuredContent as Json,
          text: content[0]?.text ?? '',
        };
      } finally {
        await client.close();
      }
    }

    it('answers a missing required argument in our error shape', async () => {
      const { isError, body, text } = await call({});
      expect(isError).toBe(true);
      expect(body.ok).toBe(false);
      expect(body.error).toEqual({
        code: 'VALIDATION_ERROR',
        message: 'probe needs: restaurant_id.',
        retryable: false,
        details: { missing: ['restaurant_id'] },
        next_step: 'Call probe again with restaurant_id.',
      });
      expect(JSON.parse(text)).toEqual(body);
    });

    it('answers a wrongly typed argument in our error shape, naming the argument', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', quantity: 'lots' });
      expect(isError).toBe(true);
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.details.problems).toEqual([expect.objectContaining({ argument: 'quantity' })]);
    });

    it('answers an out-of-range argument in our error shape', async () => {
      const { body } = await call({ restaurant_id: 'R001', quantity: 101 });
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('coerces numeric strings', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', quantity: '2' });
      expect(isError).toBe(false);
      expect(body.received).toEqual({ restaurant_id: 'R001', quantity: 2 });
    });

    it('accepts aliases, ignores nulls, and echoes arguments it does not know', async () => {
      const { isError, body } = await call({
        id: 'R002',
        qty: 3,
        outcome: null,
        colour: 'blue',
        constructor: 'x',
      });
      expect(isError).toBe(false);
      expect(body.received).toEqual({ restaurant_id: 'R002', quantity: 3 });
      expect(body.ignored_arguments).toEqual(['colour', 'constructor']);
    });

    it.each(['restaurantId', 'restaurantID', 'restaurant-id', 'Restaurant_Id'])(
      'reads a known name in another spelling: %s',
      async (name) => {
        const { isError, body } = await call({ [name]: 'R003', QTY: '2' });
        expect(isError).toBe(false);
        expect(body.received).toEqual({ restaurant_id: 'R003', quantity: 2 });
        expect(body.ignored_arguments).toBeUndefined();
      },
    );

    it('another spelling with a different value is a conflict, like any second name', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', restaurantId: 'R999' });
      expect(isError).toBe(true);
      expect(body.error.details).toEqual({ arguments: ['restaurant_id', 'restaurantId'] });
    });

    it('an optional argument sent as empty text was not given', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', outcome: '  ', quantity: '' });
      expect(isError).toBe(false);
      expect(body.received).toEqual({ restaurant_id: 'R001' });
    });

    it('a refusal also names the arguments that were not read', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', outcome: 'refuse', colour: 'blue' });
      expect(isError).toBe(true);
      expect(body.error.code).toBe('CONFIRMATION_ALREADY_USED');
      expect(body.ignored_arguments).toEqual(['colour']);
    });

    it('refuses one argument sent under two names with different values', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', id: 'R999' });
      expect(isError).toBe(true);
      expect(body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { arguments: ['restaurant_id', 'id'] },
      });
    });

    it('accepts one argument sent under two names with the same value', async () => {
      const { body } = await call({ restaurant_id: 'R001', id: 'R001' });
      expect(body.received).toEqual({ restaurant_id: 'R001' });
      expect(body.ignored_arguments).toEqual(['id']);
    });

    it('uses the alias when the canonical name is sent empty', async () => {
      const { body } = await call({ restaurant_id: '', id: 'R001' });
      expect(body.received).toEqual({ restaurant_id: 'R001' });
    });

    it('echoes at most twenty unknown argument names, each cut to sixty characters', async () => {
      const unknown = Object.fromEntries(
        Array.from({ length: 50 }, (_, index) => [`${'x'.repeat(100)}${index}`, 1]),
      );
      const { body } = await call({ restaurant_id: 'R001', ...unknown });
      expect(body.ignored_arguments).toHaveLength(20);
      expect(body.ignored_arguments[0]).toHaveLength(60);
    });

    it('returns a business refusal with its code, next step and recovery fields at the top level', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', outcome: 'refuse' });
      expect(isError).toBe(true);
      expect(body).toMatchObject({
        ok: false,
        order_id: 'O-1',
        status: 'PLACED',
        total: 250,
        error: { code: 'CONFIRMATION_ALREADY_USED', next_step: 'Call track_order with the order id.' },
      });
    });

    it('hides the detail of an unexpected failure', async () => {
      const { isError, body, text } = await call({ restaurant_id: 'R001', outcome: 'crash' });
      expect(isError).toBe(true);
      expect(body.error.code).toBe('INTERNAL_ERROR');
      expect(body.error.retryable).toBe(true);
      expect(text).not.toContain('secret internal detail');
      expect(text).not.toContain('db.ts');
    });

    it('does not let a tool payload overwrite ok or profile', async () => {
      const { isError, body } = await call({ restaurant_id: 'R001', outcome: 'impersonate' });
      expect(isError).toBe(false);
      expect(body.ok).toBe(true);
      expect(body.profile.diet).toBe('veg');
      expect(body.total).toBe(1);
    });

    it('echoes the profile and the profile-wide warnings on successes and failures alike', async () => {
      const expectedProfile = { diet: 'veg', allergens: [], city: 'Pune', budget: 400 };
      for (const args of [{ restaurant_id: 'R001' }, {}]) {
        const { body } = await call(args);
        expect(body.profile).toEqual(expectedProfile);
        expect(body.warnings).toEqual([expect.objectContaining({ code: 'ALLERGEN_NOT_TRACKED' })]);
      }
    });
  },
);

describe('tool wrapper through a hand-written request', () => {
  it('answers a missing argument with HTTP 200 and an isError result in our shape', async () => {
    const result = await callToolRaw(app.baseUrl, token, 'probe', {});
    expect(result.status).toBe(200);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('VALIDATION_ERROR');
  });

  it('tolerates a tools/call with no arguments member at all', async () => {
    const response = await rpc(app.baseUrl, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'probe' },
    });
    const body = (await response.json()) as { result: { structuredContent: Json } };
    expect(body.result.structuredContent.error.code).toBe('VALIDATION_ERROR');
  });
});

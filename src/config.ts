import * as z from 'zod';

const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

const envSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z.enum(['development', 'test', 'production']).default('development'),
  ),
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(65535).default(3000)),
  HOST: z.preprocess(emptyToUndefined, z.string().optional()),
  DATABASE_URL: z.preprocess(emptyToUndefined, z.string().optional()),
  PGLITE_DIR: z.preprocess(emptyToUndefined, z.string().default('./pgdata')),
  // 1 is real time. A larger number makes orders move through their stages faster (for demonstrations).
  LIFECYCLE_SPEED: z.preprocess(emptyToUndefined, z.coerce.number().min(1).max(10_000).default(1)),
  // The chat assistant. Without a key the assistant is off; everything else works.
  OPENAI_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  // Another server that speaks the same Chat Completions protocol may be named here.
  OPENAI_BASE_URL: z.preprocess(emptyToUndefined, z.url().default('https://api.openai.com/v1')),
  LLM_MODEL: z.preprocess(emptyToUndefined, z.string().default('gpt-6-luna')),
  // A provider's limit on requests in one minute, when it is low (a free tier, for example).
  // Requests then wait for room and are not refused. Empty means no such limit.
  LLM_REQUESTS_PER_MINUTE: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(100_000).optional(),
  ),
  // Speech to text for the microphone button; uses the same key and address. `transcriptions`
  // asks the provider's transcription endpoint; `chat` lets a chat model listen to the
  // recording, for a provider that has no such endpoint.
  TRANSCRIBE_VIA: z.preprocess(
    emptyToUndefined,
    z.enum(['transcriptions', 'chat']).default('transcriptions'),
  ),
  // Empty means `gpt-4o-mini-transcribe` for `transcriptions` and the chat model for `chat`.
  TRANSCRIBE_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  // Tokens all users together may use in one UTC day.
  LLM_DAILY_TOKEN_CAP: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(1_000_000_000).default(3_000_000),
  ),
  // Set by the hosting platform: the address the service has from outside. When it is present,
  // the service asks for its own health endpoint there so that a free instance stays awake.
  RENDER_EXTERNAL_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  // How many proxies of the hosting platform stand between a visitor and this process. The
  // visitor's address is read that many entries from the end of X-Forwarded-For; a wrong
  // number makes every visitor look like one address (a proxy's) to the sign-in limits.
  TRUST_PROXY_HOPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(10).default(1)),
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ),
});

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  databaseUrl: string | undefined;
  pgliteDir: string;
  logLevel: string;
  lifecycleSpeed: number;
  openAiApiKey: string | undefined;
  openAiBaseUrl: string;
  llmModel: string;
  llmRequestsPerMinute: number | undefined;
  transcribeVia: 'transcriptions' | 'chat';
  transcribeModel: string;
  llmDailyTokenCap: number;
  publicUrl: string | undefined;
  trustProxyHops: number;
}

/** Reads and validates the environment once, at start-up. A bad value stops the process. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.parse(env);
  if (parsed.NODE_ENV === 'production' && !parsed.DATABASE_URL) {
    // Without this check a deployment would start on an empty embedded database and lose every order on restart.
    throw new Error('DATABASE_URL is required when NODE_ENV=production');
  }
  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    // A hosting platform routes traffic from outside the container; a laptop should not listen publicly.
    host: parsed.HOST ?? (parsed.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
    databaseUrl: parsed.DATABASE_URL,
    pgliteDir: parsed.PGLITE_DIR,
    logLevel: parsed.LOG_LEVEL,
    lifecycleSpeed: parsed.LIFECYCLE_SPEED,
    openAiApiKey: parsed.OPENAI_API_KEY,
    openAiBaseUrl: parsed.OPENAI_BASE_URL,
    llmModel: parsed.LLM_MODEL,
    llmRequestsPerMinute: parsed.LLM_REQUESTS_PER_MINUTE,
    transcribeVia: parsed.TRANSCRIBE_VIA,
    transcribeModel:
      parsed.TRANSCRIBE_MODEL ??
      (parsed.TRANSCRIBE_VIA === 'chat' ? parsed.LLM_MODEL : 'gpt-4o-mini-transcribe'),
    llmDailyTokenCap: parsed.LLM_DAILY_TOKEN_CAP,
    publicUrl: parsed.RENDER_EXTERNAL_URL,
    trustProxyHops: parsed.TRUST_PROXY_HOPS,
  };
}

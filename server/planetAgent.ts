// Prompt -> Planet via the Anthropic API: one Claude call turns a sentence into the next PlanetSpec.
// Runs only inside the Vite dev server (see vite.config.ts), so the API credentials never reach the page.
// Credentials: `ant auth login`, or ANTHROPIC_API_KEY in the environment of `pnpm dev`.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { buildUserMessage, ResultSchema, sanitize, SYSTEM, type PlanetRequest, type PlanetResponse } from '../src/prompt/planetPrompt';

export type { PlanetRequest, PlanetResponse };

const MODEL = 'claude-opus-5-5';
let client: Anthropic | null = null;

export async function planetAgent(req: PlanetRequest): Promise<PlanetResponse> {
  client ??= new Anthropic();
  const content = buildUserMessage(req);

  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: betaZodOutputFormat(ResultSchema) },
    system: SYSTEM,
    messages: [{ role: 'user', content }],
  });
  if (response.stop_reason === 'refusal') return { action: 'none', summary: 'Claude declined this request.', spec: null };
  if (response.stop_reason === 'max_tokens') throw new Error('the reply was cut off (max_tokens)');
  const out = response.parsed_output;
  if (!out) throw new Error('the reply did not match the schema');
  return { action: out.action, summary: out.summary, spec: out.action === 'apply' ? sanitize(out.spec) : null };
}

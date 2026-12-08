// Prompt -> Planet straight from the browser through OpenRouter, with the player's own key. This is what
// makes the feature work on the static build (GitHub Pages): no server, the key never leaves the
// player's browser except to openrouter.ai. Give each player their own key with a spending limit.
import { z } from 'zod';
import { buildUserMessage, ResultSchema, sanitize, SYSTEM, type PlanetRequest, type PlanetResponse } from './planetPrompt';

/** The models the panel offers, best first. Picked with tools/model-eval.mjs. */
export const OPENROUTER_MODELS = [
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5' },
  { id: 'openai/gpt-6-luna', label: 'GPT-6 Luna' },
] as const;
export type OpenRouterModel = (typeof OPENROUTER_MODELS)[number]['id'];

let schema: Record<string, unknown> | null = null;
const jsonSchema = () => {
  if (!schema) {
    schema = z.toJSONSchema(ResultSchema) as Record<string, unknown>;
    delete schema.$schema;
  }
  return schema;
};

export async function openRouterPlanet(key: string, model: OpenRouterModel, req: PlanetRequest): Promise<PlanetResponse> {
  let res: Response;
  try {
    res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Tiny Planet' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: buildUserMessage(req) }],
        response_format: { type: 'json_schema', json_schema: { name: 'planet_change', strict: true, schema: jsonSchema() } },
        provider: { require_parameters: true },
        reasoning: { effort: 'low' },
        max_tokens: 8000,
      }),
    });
  } catch {
    throw new Error('Could not reach OpenRouter (offline?).');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message ?? `HTTP ${res.status}`;
    if (res.status === 401) throw new Error('OpenRouter rejected the key. Check it in the key settings.');
    if (res.status === 402) throw new Error('This OpenRouter key is out of credits.');
    if (res.status === 403) throw new Error(`This key has reached its spending limit or is disabled (${msg}).`);
    if (res.status === 429) throw new Error('Too many requests right now, try again in a moment.');
    throw new Error(`OpenRouter: ${msg}`);
  }
  const text: string = body?.choices?.[0]?.message?.content ?? '';
  let parsed;
  try {
    parsed = ResultSchema.safeParse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')));
  } catch {
    throw new Error('The model did not reply with JSON. Try again.');
  }
  if (!parsed.success) throw new Error('The reply did not match the planet format. Try again.');
  const out = parsed.data;
  return { action: out.action, summary: out.summary, spec: out.action === 'apply' ? sanitize(out.spec) : null };
}

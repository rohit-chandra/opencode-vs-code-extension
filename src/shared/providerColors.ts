import type { EngineId, ModelRef } from './types';

/**
 * The colour of whoever makes the model you are talking to, so the chat shows at a glance
 * which provider a session is using: Claude orange, OpenAI green, Gemini blue, and so on.
 *
 * The model decides, not the route to it: Claude through Copilot, OpenRouter or opencode is
 * still Claude. When the model id says nothing (an alias such as `default`, or a maker this
 * table has not heard of), the provider and then the engine decide, so every engine and model
 * has a colour: a model from a new lab shows the colour of the engine it runs in.
 */
export interface ProviderBrand {
  id: string;
  label: string;
  /** Works on dark and light themes; the stylesheet mixes it for subtler uses. */
  color: string;
}

const BRANDS: Record<string, ProviderBrand> = {
  anthropic: { id: 'anthropic', label: 'Anthropic (Claude)', color: '#d97757' },
  openai: { id: 'openai', label: 'OpenAI', color: '#10a37f' },
  google: { id: 'google', label: 'Google (Gemini)', color: '#4285f4' },
  // xAI's own identity is black and white, which read as "no colour" on the companion.
  xai: { id: 'xai', label: 'xAI (Grok)', color: '#ec4899' },
  mistral: { id: 'mistral', label: 'Mistral', color: '#ffb000' },
  deepseek: { id: 'deepseek', label: 'DeepSeek', color: '#4d6bfe' },
  meta: { id: 'meta', label: 'Meta (Llama)', color: '#0a7cff' },
  qwen: { id: 'qwen', label: 'Qwen', color: '#7c6cf2' },
  moonshot: { id: 'moonshot', label: 'Moonshot (Kimi)', color: '#5b8def' },
  zhipu: { id: 'zhipu', label: 'Z.ai (GLM)', color: '#3b82f6' },
  huggingface: { id: 'huggingface', label: 'Hugging Face', color: '#ffd21e' },
  copilot: { id: 'copilot', label: 'GitHub Copilot', color: '#a371f7' },
  // Yellow: opencode's teal read as the same colour as OpenAI's green at a glance.
  opencode: { id: 'opencode', label: 'opencode', color: '#e8c547' },
  local: { id: 'local', label: 'Local model', color: '#22d3ee' },
  direct: { id: 'direct', label: 'Your own endpoint', color: '#22d3ee' },
};

/** Model id patterns, most specific first. Matched anywhere in `provider/model`. */
const MODEL_PATTERNS: [RegExp, string][] = [
  [/claude|anthropic|\b(opus|sonnet|haiku|fable|mythos)\b/i, 'anthropic'],
  [/gemini|gemma|google/i, 'google'],
  [/grok|x-ai|\bxai\b/i, 'xai'],
  [/deepseek/i, 'deepseek'],
  [/qwen|qwq|alibaba/i, 'qwen'],
  [/llama|meta-llama/i, 'meta'],
  [/mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/i, 'mistral'],
  [/kimi|moonshot/i, 'moonshot'],
  [/\bglm|zhipu|z-ai/i, 'zhipu'],
  [/\bgpt|\bo[1-9](-|$)|openai|codex|chatgpt/i, 'openai'],
];

/** Providers (the first half of a model ref) that say who makes the model. */
const PROVIDERS: Record<string, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  'google-vertex': 'google',
  xai: 'xai',
  mistral: 'mistral',
  deepseek: 'deepseek',
  huggingface: 'huggingface',
  'hf-endpoint': 'huggingface',
  'hf-tgi': 'local',
  ollama: 'local',
  lmstudio: 'local',
  opencode: 'opencode',
  copilot: 'copilot',
  'github-copilot': 'copilot',
};

const ENGINES: Record<EngineId, string> = {
  opencode: 'opencode',
  'claude-code': 'anthropic',
  codex: 'openai',
  'vscode-lm': 'copilot',
  direct: 'direct',
};

/** The colour of an engine itself: what a session in the history is tagged with. */
export function engineBrand(engine: EngineId): ProviderBrand {
  return BRANDS[ENGINES[engine]]!;
}

/** The brand of the model in use; the engine's own when the model says nothing about its maker. */
export function providerBrand(engine: EngineId, model: ModelRef | undefined): ProviderBrand {
  // An engine tied to one vendor wins: Claude Code is Claude whatever alias is picked.
  const fixed = engine === 'claude-code' || engine === 'codex' ? ENGINES[engine] : undefined;
  if (fixed) return BRANDS[fixed]!;
  if (model) {
    const id = `${model.providerId}/${model.modelId}`;
    for (const [re, brand] of MODEL_PATTERNS) if (re.test(model.modelId)) return BRANDS[brand]!;
    const byProvider = PROVIDERS[model.providerId.toLowerCase()];
    if (byProvider) return BRANDS[byProvider]!;
    for (const [re, brand] of MODEL_PATTERNS) if (re.test(id)) return BRANDS[brand]!;
  }
  return engineBrand(engine);
}

/** Every colour in use, for the tests that check none is grey and all can be read. */
export const BRAND_COLORS: readonly ProviderBrand[] = Object.values(BRANDS);

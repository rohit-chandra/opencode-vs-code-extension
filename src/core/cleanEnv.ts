import type { EngineId } from '../shared/types';

/**
 * The environment an engine is started with, without variables that look like secrets.
 *
 * An agent can print its own environment (`env`, `printenv`) or hand it to a tool, so a token
 * that was set for something else (a GitHub token for `gh`, a cloud key for a deploy script)
 * is one command away from the model. OpenHub starts every engine without such variables,
 * except the ones the engine signs in with and the ones the user allowed for the project.
 *
 * Pure: the caller gives the environment, the engine and what to keep; nothing is read here.
 */

/** Why a variable is taken out, in one word for the notice ("token", "key", …). */
export type SecretKind = 'token' | 'key' | 'password' | 'secret' | 'credential';

export interface RemovedVar {
  name: string;
  kind: SecretKind;
}

export interface KeptVar {
  name: string;
  /** Said after the name: "Claude Code signs in with it", "allowed for this project". */
  reason: string;
}

export interface CleanResult {
  env: NodeJS.ProcessEnv;
  removed: RemovedVar[];
  kept: KeptVar[];
}

/** Known secret variables whose names the patterns below would miss or that are worth naming. */
const KNOWN: Record<string, SecretKind> = {
  GITHUB_TOKEN: 'token',
  GH_TOKEN: 'token',
  GH_ENTERPRISE_TOKEN: 'token',
  GITLAB_TOKEN: 'token',
  AWS_SECRET_ACCESS_KEY: 'key',
  AWS_SESSION_TOKEN: 'token',
  AWS_ACCESS_KEY_ID: 'key',
  NPM_TOKEN: 'token',
  NODE_AUTH_TOKEN: 'token',
  HF_TOKEN: 'token',
  HUGGING_FACE_HUB_TOKEN: 'token',
  DOCKER_PASSWORD: 'password',
  DOCKER_AUTH_CONFIG: 'credential',
  PGPASSWORD: 'password',
  MYSQL_PWD: 'password',
  DATABASE_URL: 'credential',
  SENTRY_AUTH_TOKEN: 'token',
  SLACK_BOT_TOKEN: 'token',
  STRIPE_SECRET_KEY: 'key',
  TWINE_PASSWORD: 'password',
  CARGO_REGISTRY_TOKEN: 'token',
  VAULT_TOKEN: 'token',
  CLOUDFLARE_API_TOKEN: 'token',
  AZURE_CLIENT_SECRET: 'secret',
  GOOGLE_APPLICATION_CREDENTIALS: 'credential',
};

/** Name patterns, tried in order; the first that matches says what kind of secret it is. */
const PATTERNS: [RegExp, SecretKind][] = [
  [/(^|_)(ACCESS|AUTH|BEARER|REFRESH|ID|API|BOT|SESSION)?_?TOKENS?(_|$)/, 'token'],
  [/(^|_)(SECRETS?)(_|$)|SECRET_?KEY/, 'secret'],
  [/(^|_)(PASSWORD|PASSWD|PASS|PWD)(_|$)|PASSWORD/, 'password'],
  [/(^|_)API_?KEYS?(_|$)|APIKEY/, 'key'],
  [/ACCESS_?KEY|PRIVATE_?KEY|SESSION_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|MASTER_?KEY|(^|_)KEY$/, 'key'],
  [/(^|_)CREDENTIALS?(_|$)/, 'credential'],
  [/(^|_)AUTH(_|$)/, 'credential'],
];

/**
 * Never taken out, whatever their names say: what a process needs to run at all, how it reaches
 * the network (proxies, certificates), and handles that are not secrets themselves (agent sockets).
 */
const NEVER = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'TERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'SSH_AUTH_SOCK',
  'XAUTHORITY',
  'GPG_AGENT_INFO',
  'KRB5CCNAME',
  'XDG_RUNTIME_DIR',
]);

/** What kind of secret a variable's name says it holds, or undefined when it does not look like one. */
export function secretKind(name: string): SecretKind | undefined {
  if (NEVER.has(name)) return undefined;
  const upper = name.toUpperCase();
  if (NEVER.has(upper)) return undefined;
  // Sockets and agent handles (SSH_AUTH_SOCK and the like) are paths, not secrets.
  if (/_SOCK(ET)?$/.test(upper)) return undefined;
  // Settings that only *mention* a secret: TOKENIZERS_PARALLELISM, a key's file path, a key's id in a keyring…
  if (/^TOKENIZERS?_/.test(upper)) return undefined;
  if (KNOWN[upper]) return KNOWN[upper];
  for (const [re, kind] of PATTERNS) if (re.test(upper)) return kind;
  return undefined;
}

/**
 * Variables opencode reads to sign in to providers (from its provider catalogue's `env` lists and
 * the AI SDK packages it loads), with the provider each is for.
 */
export const OPENCODE_PROVIDER_VARS: [RegExp, string][] = [
  [/^OPENAI_API_KEY$/, 'OpenAI'],
  [/^ANTHROPIC_API_KEY$|^ANTHROPIC_AUTH_TOKEN$/, 'Anthropic'],
  [/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY)$/, 'Google'],
  [/^GOOGLE_APPLICATION_CREDENTIALS$|^GOOGLE_CLOUD_/, 'Google Vertex AI'],
  [/^OPENROUTER_API_KEY$/, 'OpenRouter'],
  [/^XAI_API_KEY$/, 'xAI'],
  [/^GROQ_API_KEY$/, 'Groq'],
  [/^MISTRAL_API_KEY$/, 'Mistral'],
  [/^DEEPSEEK_API_KEY$/, 'DeepSeek'],
  [/^TOGETHER_(AI_)?API_KEY$/, 'Together AI'],
  [/^FIREWORKS_API_KEY$/, 'Fireworks'],
  [/^CEREBRAS_API_KEY$/, 'Cerebras'],
  [/^PERPLEXITY_API_KEY$/, 'Perplexity'],
  [/^COHERE_API_KEY$/, 'Cohere'],
  [/^HF_TOKEN$|^HUGGINGFACE_API_KEY$/, 'Hugging Face'],
  [/^GITHUB_TOKEN$/, 'GitHub Models'],
  [/^OPENCODE_API_KEY$/, 'OpenCode Zen'],
  [/^ZHIPU_API_KEY$|^ZAI_API_KEY$/, 'Z.AI'],
  [/^MOONSHOT_API_KEY$/, 'Moonshot'],
  [/^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|BEARER_TOKEN_BEDROCK|PROFILE)$/, 'Amazon Bedrock'],
  [/^AZURE_(API_KEY|OPENAI_API_KEY|RESOURCE_NAME|CLIENT_SECRET|CLIENT_ID|TENANT_ID)$/, 'Azure'],
  [/^VERCEL_API_KEY$|^AI_GATEWAY_API_KEY$/, 'Vercel AI Gateway'],
];

/**
 * What an engine signs in with, among the variables of `env`: name → the reason shown on the
 * notice. `mode` is OpenHub's sign-in setting of Claude Code and Codex.
 */
export function signInVars(engine: EngineId, env: NodeJS.ProcessEnv, mode?: 'subscription' | 'apiKey'): Record<string, string> {
  const out: Record<string, string> = {};
  const has = (k: string) => typeof env[k] === 'string' && env[k] !== '';
  if (engine === 'claude-code') {
    const why = 'Claude Code signs in with it';
    if (mode === 'apiKey' && has('ANTHROPIC_API_KEY')) out.ANTHROPIC_API_KEY = why;
    if (has('CLAUDE_CODE_OAUTH_TOKEN')) out.CLAUDE_CODE_OAUTH_TOKEN = why;
    if (mode === 'apiKey' && has('ANTHROPIC_AUTH_TOKEN')) out.ANTHROPIC_AUTH_TOKEN = why;
    // Claude Code on Bedrock or Vertex signs in with the cloud's own credentials.
    if (has('CLAUDE_CODE_USE_BEDROCK')) for (const k of Object.keys(env)) if (/^AWS_/.test(k) && has(k)) out[k] = 'Claude Code uses it for Amazon Bedrock';
    if (has('CLAUDE_CODE_USE_VERTEX') && has('GOOGLE_APPLICATION_CREDENTIALS')) out.GOOGLE_APPLICATION_CREDENTIALS = 'Claude Code uses it for Vertex AI';
  } else if (engine === 'codex') {
    const why = 'Codex signs in with it';
    if (mode === 'apiKey') for (const k of ['CODEX_API_KEY', 'OPENAI_API_KEY']) if (has(k)) out[k] = why;
  } else if (engine === 'opencode') {
    for (const k of Object.keys(env)) {
      if (!has(k)) continue;
      const hit = OPENCODE_PROVIDER_VARS.find(([re]) => re.test(k));
      if (hit) out[k] = `opencode uses it for ${hit[1]}`;
    }
  }
  return out;
}

/**
 * `env` without secret-looking variables. `signIn`: names the engine signs in with (name →
 * reason), `allowed`: names the user allowed for the project, `explicit`: names the caller set on
 * purpose (an MCP server's own `env`), which are kept without being listed.
 */
export function cleanEnv(env: NodeJS.ProcessEnv, options: { signIn?: Record<string, string>; allowed?: string[]; explicit?: string[] } = {}): CleanResult {
  const out: NodeJS.ProcessEnv = {};
  const removed: RemovedVar[] = [];
  const kept: KeptVar[] = [];
  const allowed = new Set((options.allowed ?? []).map((n) => n.toUpperCase()));
  const explicit = new Set(options.explicit ?? []);
  const signIn = options.signIn ?? {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const kind = explicit.has(name) ? undefined : secretKind(name);
    if (!kind) {
      out[name] = value;
      continue;
    }
    if (signIn[name]) {
      out[name] = value;
      kept.push({ name, reason: signIn[name] });
    } else if (allowed.has(name.toUpperCase())) {
      out[name] = value;
      kept.push({ name, reason: 'allowed for this project' });
    } else {
      removed.push({ name, kind });
    }
  }
  removed.sort((a, b) => a.name.localeCompare(b.name));
  kept.sort((a, b) => a.name.localeCompare(b.name));
  return { env: out, removed, kept };
}

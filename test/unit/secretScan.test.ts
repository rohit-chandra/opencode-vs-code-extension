import { describe, expect, it } from 'vitest';
import { hostOfUrl, isLocalHost, looksRandom, maskSecrets, nearestHost, scanOutbound, scanSecrets, secretsTitle, siteOf, suggestName } from '../../src/shared/secretScan';

// Fake values are put together at run time so no scanner of this repository flags the file.
const r = (n: number, set = 'aB3xK9mQ2vL7pR4tZ8nW1cD6hJ5fG0sY') => Array.from({ length: n }, (_, i) => set[(i * 7 + n) % set.length]).join('');
const one = (text: string) => {
  const m = scanSecrets(text);
  expect(m, text).toHaveLength(1);
  return m[0];
};

describe('secret scanner: known formats', () => {
  const cases: [string, string, string][] = [
    ['AWS access key', 'AK' + 'IAZ7Q3K9LMX2V4B8N1', 'AWS access key'],
    ['GitHub classic', 'gh' + 'p_' + r(36), 'GitHub personal access token'],
    ['GitHub fine-grained', 'github' + '_pat_' + r(22) + '_' + r(59), 'GitHub personal access token'],
    ['GitHub OAuth', 'gh' + 'o_' + r(36), 'GitHub token'],
    ['GitHub server', 'gh' + 's_' + r(36), 'GitHub token'],
    ['GitLab', 'gl' + 'pat-' + r(20), 'GitLab personal access token'],
    ['Anthropic', 'sk-' + 'ant-api03-' + r(80), 'Anthropic API key'],
    ['OpenAI project', 'sk-' + 'proj-' + r(48), 'OpenAI API key'],
    ['OpenAI legacy', 'sk-' + r(48), 'OpenAI API key'],
    ['OpenRouter', 'sk-' + 'or-v1-' + r(64, '0123456789abcdef'), 'OpenRouter API key'],
    ['Google', 'AI' + 'za' + r(35), 'Google API key'],
    ['Slack', 'xo' + 'xb-123456789012-' + r(24), 'Slack token'],
    ['Stripe', 'sk' + '_live_' + r(24), 'Stripe secret key'],
    ['Twilio', 'S' + 'K' + r(32, '0123456789abcdef'), 'Twilio API key'],
    ['SendGrid', 'S' + 'G.' + r(22) + '.' + r(43), 'SendGrid API key'],
    ['npm', 'np' + 'm_' + r(36), 'npm token'],
    ['PyPI', 'py' + 'pi-AgEIcHlwaS5vcmc' + r(60), 'PyPI token'],
    ['Hugging Face', 'h' + 'f_' + r(34), 'Hugging Face token'],
    ['JWT', 'ey' + 'J' + r(20) + '.ey' + 'J' + r(30) + '.' + r(43), 'JSON web token'],
    ['Groq', 'gs' + 'k_' + r(52), 'Groq API key'],
    ['DigitalOcean', 'do' + 'p_v1_' + r(64, '0123456789abcdef'), 'DigitalOcean token'],
    ['Databricks', 'da' + 'pi' + r(32, '0123456789abcdef'), 'Databricks token'],
  ];
  for (const [name, value, kind] of cases) {
    it(`finds ${name}`, () => {
      const m = one(`here it is: ${value} thanks`);
      expect(m.kind).toBe(kind);
      expect(m.value).toBe(value);
    });
  }

  it('finds a private key block, and says it cannot be saved', () => {
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${r(70)}\n${r(70)}\n-----END OPENSSH PRIVATE KEY-----`;
    const m = one(`my key:\n${pem}\nok`);
    expect(m.kind).toBe('private key');
    expect(m.value).toBe(pem);
    expect(m.saveable).toBe(false);
  });

  it('finds the password of a connection string, and only the password', () => {
    const m = one('use postgres://app:Pq7' + 'zLx2Vm9Kd@db.internal:5432/main');
    expect(m.kind).toBe('password in a connection string');
    expect(m.value).toBe('Pq7zLx2Vm9Kd');
    expect(m.saveable).toBe(false);
    expect(scanSecrets('postgres://user:password@localhost/db')).toEqual([]);
    expect(scanSecrets('postgres://user:${DB_PASSWORD}@localhost/db')).toEqual([]);
  });

  it('finds an AWS secret key next to its access key id', () => {
    const text = `AWS_ACCESS_KEY_ID=AK${'IAZ7Q3K9LMX2V4B8N1'}\nAWS_SECRET_ACCESS_KEY=${'wJ7rXUtnFEMI/K7MD9NG/bPxRfiCY3Q8zLmN0aWs'}`;
    const kinds = scanSecrets(text).map((m) => m.kind);
    expect(kinds).toEqual(['AWS access key', 'AWS secret key']);
  });

  it('finds bearer tokens in headers', () => {
    const m = one('curl -H "Authorization: Bearer ' + r(40) + '" https://api.example.com/x');
    expect(m.kind).toBe('bearer token');
    expect(m.site).toBe('api.example.com');
  });

  it('finds an Azure storage key in a connection string', () => {
    const m = one('DefaultEndpointsProtocol=https;AccountName=x;AccountKey=' + r(86) + '==;EndpointSuffix=core.windows.net');
    expect(m.kind).toBe('Azure storage key');
  });
});

describe('secret scanner: labelled values', () => {
  it('finds the token of the mock message, with the site and a name', () => {
    const token = 'wkp' + '_8fK2mQ9xTzL4vR7nB1cD6hJ3';
    const text = 'Yes, update the Release notes page on wiki.example.com. My token: ' + token;
    const m = one(text);
    expect(m.kind).toBe('personal access token');
    expect(m.value).toBe(token);
    expect(m.site).toBe('wiki.example.com');
    expect(m.name).toBe('wiki-pat');
    expect(m.saveable).toBe(true);
    expect(secretsTitle([m])).toBe('Your message has a personal access token');
  });

  it('reads KEY=, key: and JSON', () => {
    expect(one('API_KEY=' + 'q8Zr4LmX2pK7vT9w').kind).toBe('API key');
    expect(one('password: "' + 'Tr0ub4dor&3xyzQ' + '"').kind).toBe('password');
    expect(one('{"client_secret": "' + 'Zx81mQpL0vT7wR3k' + '"}').kind).toBe('client secret');
  });

  it('leaves placeholders and ordinary values alone', () => {
    for (const text of [
      'API_KEY=<your-key>',
      'token: xxxxxxxxxxxxxxxx',
      'password=changeme',
      'TOKEN=${GITHUB_TOKEN}',
      'api_key = process.env.OPENAI_API_KEY',
      'secret: your-secret-here',
      'token: example-token-1234',
      'password: hunter2',
      'token is not_a_secret_name',
      'key: some_constant_name',
    ]) expect(scanSecrets(text), text).toEqual([]);
  });
});

describe('secret scanner: false positives', () => {
  it('ignores UUIDs, git SHAs, checksums, base64 images, words and prices', () => {
    for (const text of [
      'session 3f2b8c1e-9a4d-4e7b-8c2f-1a2b3c4d5e6f started',
      'commit 9fceb02d0ae598e95dc970b74767f19372d61af8 fixed it',
      'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'token: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      '![x](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==)',
      'It costs $5 and the password is in the manager.',
      'The function getAccessToken returns the token for the session.',
      'Run npm install and then npm test.',
      'see https://example.com/docs/api-keys for how to make one',
      'key: src/components/Composer.tsx',
    ]) expect(scanSecrets(text), text).toEqual([]);
  });

  it("does not report AWS's documented example keys", () => {
    expect(scanSecrets('AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE')).toEqual([]);
    expect(scanSecrets('aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toEqual([]);
  });

  it('honours the ignore list (exact and /regex/) and extra patterns', () => {
    const v = 'q8Zr4LmX2pK7vT9w';
    expect(scanSecrets(`API_KEY=${v}`, { ignore: [v] })).toEqual([]);
    expect(scanSecrets(`API_KEY=${v}`, { ignore: ['/^q8Z/'] })).toEqual([]);
    const m = scanSecrets('internal ACME-12345-ABCDE here', { extraPatterns: ['ACME-\\d{5}-[A-Z]{5}', '('] });
    expect(m.map((x) => x.value)).toEqual(['ACME-12345-ABCDE']);
  });
});

describe('secret scanner: speed', () => {
  it('stays linear on long text that looks almost like labels (a 1 MB terminal log is scanned before every send)', () => {
    for (const text of ['a_'.repeat(200_000), 'ab-cd-'.repeat(80_000) + 'token', Array.from({ length: 30_000 }, (_, i) => `some_var_name_${i}_x`).join('_'), 'x'.repeat(500_000)]) {
      const t = Date.now();
      scanSecrets(text);
      expect(Date.now() - t, text.slice(0, 20)).toBeLessThan(1500);
    }
  });
});

describe('secret scanner: helpers', () => {
  it('masks every secret', () => {
    const { text, matches } = maskSecrets('a ' + 'gh' + 'p_' + r(36) + ' and API_KEY=' + 'q8Zr4LmX2pK7vT9w');
    expect(matches).toHaveLength(2);
    expect(text).toBe('a [SECRET: GitHub personal access token removed] and API_KEY=[SECRET: API key removed]');
  });

  it('scans attachments too', () => {
    const found = scanOutbound({ text: 'see the log', attachments: [{ id: 'a1', name: 'out', label: 'npm run deploy', text: 'NPM_TOKEN=' + 'np' + 'm_' + r(36) }] });
    expect(found).toHaveLength(1);
    expect(found[0].where).toBe('a1');
    expect(found[0].whereLabel).toBe('npm run deploy');
  });

  it('finds the nearest host and names a secret after it', () => {
    expect(nearestHost('open https://jira.acme.io/x then token abc', 36, 39)).toBe('jira.acme.io');
    expect(nearestHost('see package.json now', 0, 3)).toBeUndefined();
    expect(suggestName('api.github.com', 'pat')).toBe('github-pat');
    expect(suggestName(undefined, 'key')).toBe('secret-key');
  });

  it('checks sites, local hosts and randomness', () => {
    expect(siteOf('https://wiki.example.com/page')).toBe('wiki.example.com');
    expect(siteOf('http://wiki.example.com')).toBeUndefined();
    expect(siteOf('not a host')).toBeUndefined();
    expect(isLocalHost('127.0.0.1')).toBe(true);
    expect(isLocalHost('[::1]')).toBe(true);
    expect(isLocalHost('api.openai.com')).toBe(false);
    expect(hostOfUrl('http://localhost:11434/v1')).toBe('localhost');
    expect(looksRandom('aaaaaaaaaaaaaaaa')).toBe(false);
    expect(secretsTitle([{ kind: 'a' }, { kind: 'b' }, { kind: 'c' }])).toBe('This looks like 3 secrets');
    expect(secretsTitle([{ kind: 'API key' }])).toBe('Your message has an API key');
  });
});

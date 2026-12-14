import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');

// The README's Download button fetches releases/latest/download/<name>. GitHub serves that only
// when the newest release has an asset with exactly that name, so the two must not drift apart.
describe('the Download button', () => {
  const readme = read('README.md');
  const links = [...readme.matchAll(/releases\/latest\/download\/([\w.-]+)/g)].map((m) => m[1]);

  it('fetches a file name without a version in it', () => {
    expect(links.length).toBeGreaterThan(0);
    expect(new Set(links)).toEqual(new Set(['openhub.vsix']));
  });

  it('names a file the Release workflow attaches to every release', () => {
    const workflow = read('.github/workflows/release.yml');
    expect(workflow).toMatch(/cp "openhub-\$VERSION\.vsix" openhub\.vsix/);
    expect(workflow).toMatch(/gh release create [^\n]* openhub\.vsix /);
    expect(workflow).toMatch(/gh release upload [^\n]* openhub\.vsix /);
  });
});

import { Marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { isInlineMath, mathBlockExtension, mathInlineExtension } from '../../webview/src/mathMarkdown';

const marked = new Marked({ gfm: true });
marked.use({ extensions: [mathBlockExtension(), mathInlineExtension()] });
const html = (md: string) => marked.parse(md) as string;
const texs = (md: string) => [...html(md).matchAll(/class="math[^"]*" data-math="(\w)" data-tex="([^"]*)"/g)].map((m) => `${m[1]}:${m[2]}`);

describe('math in replies', () => {
  it('draws $…$ and \\(…\\) inline, $$…$$ and \\[…\\] as blocks', () => {
    expect(texs('Where $P$ is the amount and \\(r\\) the rate.')).toEqual(['i:P', 'i:r']);
    expect(texs('$$\nM = P \\cdot \\frac{r(1+r)^n}{(1+r)^n-1}\n$$')).toEqual(['b:M = P \\cdot \\frac{r(1+r)^n}{(1+r)^n-1}']);
    expect(texs('\\[\nE = mc^2\n\\]')).toEqual(['b:E = mc^2']);
    expect(texs('so $$x^2$$ in a line')).toEqual(['d:x^2']);
  });

  it('a block gets Copy LaTeX', () => {
    expect(html('$$a+b$$')).toContain('data-action="copy-tex"');
    expect(html('$$a+b$$')).toContain('data-tex="a+b"');
  });

  it('leaves prices alone', () => {
    expect(texs('It costs $5 and $10 a month.')).toEqual([]);
    expect(texs('Between $5-$10.')).toEqual([]);
    expect(texs('Pay $5, or $ 6 later.')).toEqual([]);
    expect(texs('From $1,200 to $1,500 per seat')).toEqual([]);
    expect(texs('US$5 or US$10')).toEqual([]);
    expect(isInlineMath('5 and ')).toBe(false);
    expect(isInlineMath('x + 1')).toBe(true);
    expect(isInlineMath(' x')).toBe(false);
  });

  it('never touches code', () => {
    expect(texs('Run `echo $HOME and $PATH` here.')).toEqual([]);
    expect(texs('```sh\necho $a$ $$b$$\n```')).toEqual([]);
    expect(html('```sh\necho $a$\n```')).toContain('echo $a$');
  });

  it('escapes the source, so a formula cannot carry markup', () => {
    const out = html('$<img src=x onerror=alert(1)>$');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
  });

  it('an escaped dollar stays a dollar', () => {
    expect(texs('\\$x\\$ is not math')).toEqual([]);
  });
});

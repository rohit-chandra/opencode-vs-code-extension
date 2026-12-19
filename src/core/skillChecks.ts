import type { Finding } from '../shared/agentSetup';
import { checkCommand } from '../shared/commandGuard';
import { scanSecrets } from '../shared/secretScan';
import type { ArchiveFile } from './skillArchive';

const TEXT = /\.(md|markdown|txt|sh|bash|zsh|ps1|psm1|bat|cmd|py|js|cjs|mjs|ts|json|ya?ml|toml|env|ini|cfg)$|^[^.]+$/i;
const SHELL_FILE = /\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i;
const SHELL_FENCE = /^(```|~~~)\s*(sh|bash|zsh|shell|console|powershell|pwsh|ps1|bat|cmd)?\s*$/i;

/**
 * What OpenHub checks in a skill's files before it installs them: the secret scanner of the chat
 * (`scanSecrets`) over every text file, and the command guard (`checkCommand`) over shell scripts
 * and the shell blocks of Markdown files. A finding holds that skill back until the user has read
 * it and says to install it anyway; nothing in the files is run either way.
 */
export function checkSkillFiles(id: string, files: readonly ArchiveFile[]): Finding[] {
  const out: Finding[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for (const f of files) {
    const base = f.path.split('/').pop() ?? f.path;
    if (!TEXT.test(base) || f.data.length > 2 * 1024 * 1024) continue;
    const text = decoder.decode(f.data);
    if (text.includes('\0')) continue;
    const lineAt = (index: number) => text.slice(0, index).split('\n').length;
    for (const m of scanSecrets(text)) out.push({ id, file: f.path, line: lineAt(m.start), what: `Looks like a ${m.kind}` });
    const shell = SHELL_FILE.test(base);
    const markdown = /\.(md|markdown)$/i.test(base);
    if (!shell && !markdown) continue;
    let inFence = false;
    let fenceIsShell = false;
    text.split('\n').forEach((line, i) => {
      const t = line.trim();
      if (markdown && /^(```|~~~)/.test(t)) {
        if (inFence) inFence = false;
        else {
          inFence = true;
          fenceIsShell = SHELL_FENCE.test(t);
        }
        return;
      }
      if (markdown && !(inFence && fenceIsShell)) return;
      if (!t || t.startsWith('#') || t.length > 500) return;
      const danger = checkCommand(t.replace(/^\$\s+/, ''), { cwd: '/project', home: '/home/user' });
      if (danger) out.push({ id, file: f.path, line: i + 1, what: `Command guard: ${danger.reason}` });
    });
  }
  return out;
}

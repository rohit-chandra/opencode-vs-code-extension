import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { safeRelative } from './skillArchive';
import { skillDescription, skillName } from './skillInstaller';

/**
 * Skills for the engines that have none of their own (Direct BYOK and Copilot). The other engines
 * read `.agents/skills` (opencode, Codex) or `.claude/skills` (Claude Code) themselves; for these
 * two OpenHub does what those agents do: the name and description of each installed skill go into
 * the system prompt, and the `skill` tool returns a skill's SKILL.md (with the list of its other
 * files), or one of those files, when the model asks for it. The tool only reads inside the skill
 * folders; it runs nothing.
 *
 * Skills come from `~/.agents/skills` and the project's `.agents/skills` (the project's win on a
 * name both have), whoever installed them.
 */

export const SKILLS_SERVER = 'openhub_skills';
export const SKILL_TOOL = 'skill';
/** The name the model sees (`exposedName` in `src/mcp/manager.ts`). */
export const SKILL_TOOL_EXPOSED = `${SKILLS_SERVER}__${SKILL_TOOL}`;

export interface LoadedSkill {
  name: string;
  description: string;
  folder: string;
  /** `disable-model-invocation: true`: only when the user asks for it by name. */
  manual: boolean;
}

const MAX_FILE = 256 * 1024;
const MAX_LISTED = 200;

export class SkillLoader {
  private cache: { at: number; key: string; skills: LoadedSkill[] } | undefined;
  /** Skills were found the last time they were listed (the `skill` tool is offered only then). */
  get any(): boolean {
    return !!this.cache?.skills.length;
  }

  constructor(
    private readonly home: () => string,
    private readonly cwd: () => string | undefined,
    private readonly ttlMs = 5000,
  ) {}

  /** Installed skills, project ones first; read again at most every few seconds. */
  async list(cwd = this.cwd()): Promise<LoadedSkill[]> {
    const key = `${this.home()}|${cwd ?? ''}`;
    if (this.cache && this.cache.key === key && Date.now() - this.cache.at < this.ttlMs) return this.cache.skills;
    const dirs = [...(cwd ? [path.join(cwd, '.agents', 'skills')] : []), path.join(this.home(), '.agents', 'skills')];
    const out: LoadedSkill[] = [];
    for (const dir of dirs) {
      const names = await fs.readdir(dir).catch(() => [] as string[]);
      for (const n of names.sort()) {
        if (n.startsWith('.')) continue;
        const folder = path.join(dir, n);
        const md = await fs.readFile(path.join(folder, 'SKILL.md'), 'utf8').catch(() => undefined);
        if (!md) continue;
        const name = skillName(md) ?? n;
        const description = skillDescription(md);
        if (!description || out.some((s) => s.name === name)) continue;
        out.push({ name, description: description.slice(0, 600), folder, manual: /^disable-model-invocation:\s*true\s*$/m.test(md.split(/\r?\n---/)[0] ?? '') });
      }
    }
    this.cache = { at: Date.now(), key, skills: out };
    return out;
  }

  /** The part of the system prompt that lists the skills, or undefined when there are none. */
  async prompt(cwd = this.cwd()): Promise<string | undefined> {
    const skills = await this.list(cwd);
    if (!skills.length) return undefined;
    return [
      `Skills are installed: folders of instructions for particular tasks. When a task matches a skill's description, call the \`${SKILL_TOOL_EXPOSED}\` tool with its name and follow what it returns before you start. Skills marked "only when asked" are used only when the user names them.`,
      ...skills.map((s) => `- ${s.name}: ${s.description}${s.manual ? ' (only when asked)' : ''}`),
    ].join('\n');
  }

  readonly tools = [
    {
      name: SKILL_TOOL,
      description: "Read an installed skill's instructions (SKILL.md and the list of its files), or one file inside the skill's folder.",
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The skill name, as listed in the system prompt.' },
          file: { type: 'string', description: "Optional: a file inside the skill's folder, relative to it, as listed by a first call." },
        },
        required: ['name'],
      },
    },
  ];

  /** The `skill` tool. */
  async call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const skill = (await this.list()).find((s) => s.name === name);
    if (!skill) return { text: `There is no installed skill called "${name}".`, isError: true };
    const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;
    if (file) {
      const rel = safeRelative(file);
      if (!rel) return { text: `"${file}" is not a file inside the skill's folder.`, isError: true };
      const full = path.join(skill.folder, ...rel.split('/'));
      const real = await fs.realpath(full).catch(() => undefined);
      const root = await fs.realpath(skill.folder).catch(() => skill.folder);
      if (!real || !(real === root || real.startsWith(root + path.sep))) return { text: `"${file}" is not a file inside the skill's folder.`, isError: true };
      const st = await fs.stat(real).catch(() => undefined);
      if (!st?.isFile()) return { text: `"${file}" is not a file in ${skill.name}.`, isError: true };
      if (st.size > MAX_FILE) return { text: `${file} is ${Math.round(st.size / 1024)} KB, too large to read here.`, isError: true };
      const buf = await fs.readFile(real);
      if (buf.includes(0)) return { text: `${file} is not a text file.`, isError: true };
      return { text: buf.toString('utf8'), isError: false };
    }
    const md = await fs.readFile(path.join(skill.folder, 'SKILL.md'), 'utf8');
    const files: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      for (const e of await fs.readdir(path.join(skill.folder, rel), { withFileTypes: true }).catch(() => [])) {
        if (files.length >= MAX_LISTED) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile() && r !== 'SKILL.md') files.push(r);
      }
    };
    await walk('');
    const listing = files.length ? `\n\n---\nOther files in this skill (read one with the \`file\` argument):\n${files.map((f) => `- ${f}`).join('\n')}` : '';
    return { text: `${md}${listing}`, isError: false };
  }
}

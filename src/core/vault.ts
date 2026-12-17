import { Emitter } from './emitter';
import type { SecretStore } from './engine';
import type { KeyValueStore } from './usageLedger';
import type { VaultAuth, VaultEntryView } from '../shared/vault';
import { VAULT_NAME } from '../shared/vault';
import { siteOf } from '../shared/secretScan';

/** A saved secret: what the chat shows, and which session a "This session" one belongs to. */
export interface VaultEntry extends VaultEntryView {
  /** For `keep: 'session'`: the conversation it was saved in (`engine:session`), once known. */
  session?: string;
  /** For `keep: 'session'`: the window that saved it; another window's start removes it. */
  window?: string;
}

const META_KEY = 'vault.entries';
const valueKey = (name: string) => `opencodeHub.vault.${name}`;

/**
 * Saved secrets. Values live in VS Code's Secret Storage (`opencodeHub.vault.<name>`), which
 * encrypts them on this computer; only names, sites and dates are in the global state. Nothing
 * here ever logs or returns a value except `value()`, which the request runner uses.
 */
export class Vault {
  private emitter = new Emitter<void>();
  readonly onDidChange = this.emitter.event;
  /** Values read once, so the outbound check can find a saved value pasted again without waiting. */
  private cache = new Map<string, string>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly store: KeyValueStore,
    /** This window's id: "This session" secrets of an earlier window are removed by `sweep`. */
    readonly windowId: string,
  ) {}

  list(): VaultEntry[] {
    return [...(this.store.get<VaultEntry[]>(META_KEY) ?? [])].filter((e) => e && VAULT_NAME.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): VaultEntry | undefined {
    return this.list().find((e) => e.name === name);
  }

  get size(): number {
    return this.list().length;
  }

  private async write(list: VaultEntry[]): Promise<void> {
    await Promise.resolve(this.store.update(META_KEY, list));
    this.emitter.fire();
  }

  /** Check a name and site; returns the problem in words, or undefined. */
  static problem(name: string, site: string, taken?: boolean): string | undefined {
    if (!VAULT_NAME.test(name)) return 'Use lowercase letters, digits and dashes for the name (up to 40).';
    if (taken) return `A secret called ${name} is saved already. Pick another name, or replace it in Saved secrets.`;
    if (/^http:\/\//i.test(site.trim())) return 'Only https sites can be used.';
    if (!siteOf(site)) return 'Enter the site as a host name, like wiki.example.com.';
    return undefined;
  }

  async save(entry: { name: string; site: string; keep: 'session' | 'forever'; auth?: VaultAuth; session?: string }, value: string): Promise<VaultEntry> {
    const site = siteOf(entry.site);
    const problem = Vault.problem(entry.name, entry.site, this.list().some((e) => e.name === entry.name));
    if (problem || !site) throw new Error(problem ?? 'Enter the site as a host name.');
    if (!value) throw new Error('The value is empty.');
    const saved: VaultEntry = { name: entry.name, site, keep: entry.keep, auth: entry.auth ?? { style: 'bearer' }, created: Date.now(), session: entry.keep === 'session' ? entry.session : undefined, window: entry.keep === 'session' ? this.windowId : undefined };
    await this.secrets.set(valueKey(entry.name), value);
    this.cache.set(entry.name, value);
    await this.write([...this.list(), saved]);
    return saved;
  }

  async replace(name: string, value: string, auth?: VaultAuth): Promise<void> {
    const list = this.list();
    const e = list.find((x) => x.name === name);
    if (!e) throw new Error(`There is no saved secret called ${name}.`);
    await this.secrets.set(valueKey(name), value);
    this.cache.set(name, value);
    await this.write(list.map((x) => (x.name === name ? { ...x, auth: auth ?? x.auth } : x)));
  }

  async remove(name: string): Promise<void> {
    this.cache.delete(name);
    await this.secrets.delete(valueKey(name));
    await this.write(this.list().filter((e) => e.name !== name));
  }

  async value(name: string): Promise<string | undefined> {
    if (!this.get(name)) return undefined;
    const v = this.cache.get(name) ?? (await this.secrets.get(valueKey(name)));
    if (v) this.cache.set(name, v);
    return v;
  }

  /** Every saved value by name (read from the store once), for finding a saved value in an outbound message. */
  async values(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const e of this.list()) {
      const v = await this.value(e.name).catch(() => undefined);
      if (v) out.set(e.name, v);
    }
    return out;
  }

  /** The values read so far, without waiting (the outbound check runs this synchronously). */
  knownValues(): Map<string, string> {
    return new Map(this.cache);
  }

  async touch(name: string): Promise<void> {
    await this.write(this.list().map((e) => (e.name === name ? { ...e, lastUsed: Date.now() } : e)));
  }

  /** A "This session" secret saved before its session existed belongs to that session from now on. */
  async bind(names: string[], session: string): Promise<void> {
    if (!names.length) return;
    await this.write(this.list().map((e) => (names.includes(e.name) && e.keep === 'session' && !e.session ? { ...e, session } : e)));
  }

  /** At start: "This session" secrets of earlier windows go. */
  async sweep(): Promise<string[]> {
    const gone = this.list().filter((e) => e.keep === 'session' && e.window !== this.windowId);
    for (const e of gone) await this.remove(e.name);
    return gone.map((e) => e.name);
  }

  /** A session was deleted: its "This session" secrets go with it. */
  async sessionDeleted(session: string): Promise<string[]> {
    const gone = this.list().filter((e) => e.keep === 'session' && e.session === session);
    for (const e of gone) await this.remove(e.name);
    return gone.map((e) => e.name);
  }

  /** May a call from this conversation use the secret? "Until I remove it" ones: any; "This session" ones: their own (or not yet bound). */
  usableBy(entry: VaultEntry, session: string | undefined): boolean {
    if (entry.keep === 'forever' || !entry.session || !session) return true;
    return entry.session === session;
  }

  view(): VaultEntryView[] {
    return this.list().map(({ name, site, keep, auth, created, lastUsed }) => ({ name, site, keep, auth, created, lastUsed }));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

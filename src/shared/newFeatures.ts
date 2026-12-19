/**
 * Features that show a "NEW" tag where they live (a / menu row, a button, a setting) until the user
 * clicks that place once. Seen ids are kept per user (`globalState`), so a tag goes away in every window.
 * A feature joins this list in the release that ships it; old ids can be removed a few releases later.
 */
export const NEW_FEATURES = ['gitAttribution', 'avatarMoves', 'agentSetup'] as const;
export type NewFeature = (typeof NEW_FEATURES)[number];

export const SEEN_FEATURES_KEY = 'newFeatures.seen';

export function isNewFeature(id: unknown): id is NewFeature {
  return typeof id === 'string' && (NEW_FEATURES as readonly string[]).includes(id);
}

/** The features whose tag still shows, in list order. Unknown ids in `seen` are ignored. */
export function unseenFeatures(seen: readonly unknown[] | undefined): NewFeature[] {
  const done = new Set(Array.isArray(seen) ? seen : []);
  return NEW_FEATURES.filter((id) => !done.has(id));
}

/**
 * The names of Agent Smith's moves and how long each plays. A module of its own with no imports, so
 * the avatar bundle can take it without the rest of `avatarMoves.ts`.
 */
export const MOVE_NAMES = ['powerUp', 'victory', 'bigDance', 'commit', 'launch', 'pratfall', 'halt', 'pocketKey', 'deepBreath', 'colourSweep', 'rewind', 'sweat', 'danceRobot', 'danceTwist', 'danceFloss'] as const;
export type MoveName = (typeof MOVE_NAMES)[number];

/** How long each move plays, in seconds. */
export const MOVE_SECONDS: Record<MoveName, number> = { powerUp: 1.5, victory: 2, bigDance: 3, commit: 1.4, launch: 1, pratfall: 1.4, halt: 0.8, pocketKey: 1, deepBreath: 1.5, colourSweep: 0.6, rewind: 0.7, sweat: 1, danceRobot: 2, danceTwist: 2, danceFloss: 2 };

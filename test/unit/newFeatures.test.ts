import { describe, expect, it } from 'vitest';
import { NEW_FEATURES, isNewFeature, unseenFeatures } from '../../src/shared/newFeatures';

describe('NEW tags', () => {
  it('shows every feature until it is seen', () => {
    expect(unseenFeatures(undefined)).toEqual([...NEW_FEATURES]);
    expect(unseenFeatures([])).toEqual([...NEW_FEATURES]);
  });
  it('drops seen ones and ignores ids it does not know', () => {
    expect(unseenFeatures(['gitAttribution', 'nope', 3])).toEqual(NEW_FEATURES.filter((f) => f !== 'gitAttribution'));
  });
  it('treats a broken stored value as nothing seen', () => {
    expect(unseenFeatures('gitAttribution' as unknown as string[])).toEqual([...NEW_FEATURES]);
  });
  it('accepts only known ids', () => {
    expect(isNewFeature('agentSetup')).toBe(true);
    expect(isNewFeature('other')).toBe(false);
    expect(isNewFeature(undefined)).toBe(false);
  });
});

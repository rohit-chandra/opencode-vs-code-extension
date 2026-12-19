import type { NewFeature } from '../../../src/shared/newFeatures';
import { useStore } from '../hooks';
import { send } from '../store';
import '../styles/newTag.css';

/** A small "NEW" tag for a feature the user has not clicked yet. Renders nothing once seen. */
export function NewTag({ id }: { id: NewFeature }) {
  const s = useStore();
  if (!s.newFeatures?.includes(id)) return null;
  return (
    <span class="new-tag" aria-label="New">
      NEW
    </span>
  );
}

/** Call from the click handler of the place that carries the tag: the tag goes away for good. */
export function seenFeature(id: NewFeature, unseen: readonly NewFeature[] | undefined): void {
  if (unseen?.includes(id)) send({ type: 'seenFeature', id });
}

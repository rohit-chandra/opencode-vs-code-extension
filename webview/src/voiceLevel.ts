import { store } from './store';

/**
 * The microphone's level (0..1) while dictation records, straight from the OpenHub Voice add-on's
 * events. Read every frame by the ribbon and by Agent Smith's singing; nothing re-renders for it.
 */
export const voiceLevel = { level: 0 };
store.onHostMessage((m) => {
  if (m.type === 'voice' && m.event.type === 'level') voiceLevel.level = m.event.value;
  if (m.type === 'voice' && m.event.type === 'stopped') voiceLevel.level = 0;
});

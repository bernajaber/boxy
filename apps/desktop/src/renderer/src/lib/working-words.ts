import {useSyncExternalStore} from 'react';

/** The label next to the activity icon. */
export type WorkingWords = 'plain' | 'playful' | 'custom' | 'off';

const STORAGE_KEY = 'rokura:working-words';
/** Set once the user acted on the one-time hint by the working row, so it doesn't come back. */
const HINT_KEY = 'rokura:working-words-hint-seen';
const DEFAULT_WORDS: WorkingWords = 'playful';
const PHRASES_KEY = 'rokura:working-words-list';

/** What the built-in rotating mode says. Keep phrases playful and free of words that imply credentials, errors, or unintended external calls. */
export const BUILT_IN_PHRASES: readonly string[] = [
  'Pinning data…',
  'Herding nodes…',
  'Bribing the IF…',
  'Flipping Switches…',
  'Nudging the Trigger…',
  'Looping items…',
  'Splitting Out…',
  'Mowing Fields…',
  'Whispering $json…',
  'Code node cooking…',
  'Wait-ing…',
  'Sticky-noting…',
  'Hyping the Agent…',
  'Tickling the Cron…',
  'Untangling noodles…',
  'Tidying the canvas…',
  'Connecting the dots…',
  'Polishing nodes…',
  'Folding JSON…',
  'Shuffling items…',
  'Tuning expressions…',
  'Counting items…',
];

/** The phrases the custom mode starts with, until the user edits the list. */
export const DEFAULT_PHRASES: readonly string[] = BUILT_IN_PHRASES.slice(0, 5);

export const MAX_PHRASES = 100;
export const MAX_PHRASE_LENGTH = 120;
const fallback = new Map<string, string>();
const listeners = new Set<() => void>();

export function isWorkingWords(value: unknown): value is WorkingWords {
  return (
    value === 'plain' ||
    value === 'playful' ||
    value === 'custom' ||
    value === 'off'
  );
}

/** True for modes that rotate through phrases and animate the working indicator. */
export function isRotatingWords(value: WorkingWords): boolean {
  return value === 'playful' || value === 'custom';
}

function read(key: string): string | null {
  try {
    return fallback.get(key) ?? localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
    fallback.delete(key);
  } catch {
    fallback.set(key, value);
  }

  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  // Another window changing it.
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) fallback.clear();
    else if (
      event.key === STORAGE_KEY ||
      event.key === HINT_KEY ||
      event.key === PHRASES_KEY
    )
      fallback.delete(event.key);
    else return;
    listener();
  };

  window.addEventListener('storage', onStorage);

  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function getWords(): WorkingWords {
  const value = read(STORAGE_KEY);

  return isWorkingWords(value) ? value : DEFAULT_WORDS;
}

export function setWorkingWords(value: WorkingWords): void {
  write(STORAGE_KEY, value);
}

export function useWorkingWords(): WorkingWords {
  return useSyncExternalStore(subscribe, getWords);
}

const getHintSeen = () => read(HINT_KEY) === '1';

export function useWorkingWordsHintSeen(): boolean {
  return useSyncExternalStore(subscribe, getHintSeen);
}

export function markWorkingWordsHintSeen(): void {
  write(HINT_KEY, '1');
}

let phrasesRaw: string | null | undefined;
let phrasesCache: readonly string[] = DEFAULT_PHRASES;

export function cleanPhrases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, MAX_PHRASE_LENGTH).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_PHRASES) break;
  }

  return result;
}

/** The user's phrases, or the defaults when none are saved. The result is stable until the list changes. */
export function getPhrases(): readonly string[] {
  const raw = read(PHRASES_KEY);

  if (raw === phrasesRaw) return phrasesCache;
  phrasesRaw = raw;
  phrasesCache = DEFAULT_PHRASES;

  if (raw !== null) {
    try {
      const list = cleanPhrases(JSON.parse(raw));

      if (list.length > 0) phrasesCache = list;
    } catch {
      // Keep the defaults for an unreadable list.
    }
  }

  return phrasesCache;
}

/** Save the phrases; an empty list brings the defaults back. */
export function setPhrases(phrases: readonly string[]): void {
  const list = cleanPhrases(phrases);

  if (list.length === 0) resetPhrases();
  else write(PHRASES_KEY, JSON.stringify(list));
}

export function resetPhrases(): void {
  try {
    localStorage.removeItem(PHRASES_KEY);
  } catch {
    // Storage blocked.
  }

  fallback.delete(PHRASES_KEY);
  for (const listener of listeners) listener();
}

export function useWorkingPhrases(): readonly string[] {
  return useSyncExternalStore(subscribe, getPhrases);
}

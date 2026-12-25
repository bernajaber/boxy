import {
  createHighlighterCore,
  type HighlighterCore,
  type ThemeRegistration,
} from 'shiki/core';
import {createJavaScriptRegexEngine} from 'shiki/engine/javascript';
import {type BundledLanguage, bundledLanguages} from 'shiki/langs';

/** Semantic token class names styled in styles/syntax.css via --syntax-* CSS variables. */
export type TokenClass =
  | 'tk-cmt'
  | 'tk-kw'
  | 'tk-str'
  | 'tk-fn'
  | 'tk-num'
  | 'tk-prop'
  | 'tk-punc';

export interface HighlightToken {
  content: string;
  offset: number;
  className?: string;
}

/** Skip highlighting pathological inputs (minified bundles, giant dumps) so the renderer never stalls. */
export const MAX_HIGHLIGHT_CHARS = 50_000;
export const MAX_HIGHLIGHT_LINE_CHARS = 2_000;

/** Bounded LRU cache for tokenized blocks so revisiting threads costs 0ms CPU. */
const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_CHARS = 4 * 1024 * 1024;

const THEME_NAME = 'n8n-werk';

/**
 * Sentinel hex colors used only inside Shiki's TextMate matcher, immediately mapped to CSS classes (tk-*)
 * so light/dark and custom user themes repaint purely in CSS with zero re-tokenization.
 */
const COLOR_TO_CLASS: Record<string, TokenClass> = {
  '#010101': 'tk-cmt',
  '#020202': 'tk-kw',
  '#030303': 'tk-str',
  '#040404': 'tk-fn',
  '#050505': 'tk-num',
  '#060606': 'tk-prop',
  '#070707': 'tk-punc',
};

const SEMANTIC_THEME: ThemeRegistration = {
  name: THEME_NAME,
  type: 'dark',
  fg: '#e0e0e0',
  bg: '#1e1e1e',
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: {foreground: '#010101', fontStyle: 'italic'},
    },
    {
      scope: [
        'keyword',
        'storage',
        'storage.type',
        'storage.modifier',
        'keyword.control',
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.operator.wordlike',
        'variable.language',
        'constant.other.option',
      ],
      settings: {foreground: '#020202'},
    },
    {
      scope: [
        'string',
        'string.quoted',
        'string.template',
        'string.regexp',
        'markup.inserted',
      ],
      settings: {foreground: '#030303'},
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'meta.function-call entity.name.function',
        'entity.name.type',
        'entity.name.class',
        'entity.other.inherited-class',
        'support.type',
        'support.class',
        'support.type.primitive',
        'support.type.builtin',
      ],
      settings: {foreground: '#040404'},
    },
    {
      scope: [
        'constant.numeric',
        'constant.language',
        'constant.character',
        'support.constant',
      ],
      settings: {foreground: '#050505'},
    },
    {
      scope: [
        'entity.name.tag',
        'entity.other.attribute-name',
        'variable.other.property',
        'variable.other.object.property',
        'support.type.property-name',
        'meta.object-literal.key',
        'markup.deleted',
      ],
      settings: {foreground: '#060606'},
    },
    {
      scope: ['punctuation', 'keyword.operator'],
      settings: {foreground: '#070707'},
    },
    {
      scope: ['markup.bold'],
      settings: {fontStyle: 'bold'},
    },
    {
      scope: ['markup.italic'],
      settings: {fontStyle: 'italic'},
    },
  ],
};

/** Extra filename and extension aliases not covered directly by Shiki's bundledLanguagesAlias. */
const EXTRA_ALIASES: Record<string, BundledLanguage> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  md: 'markdown',
  sh: 'shellscript',
  shell: 'shellscript',
  zsh: 'shellscript',
  bash: 'shellscript',
  console: 'shellscript',
  dockerfile: 'docker',
  makefile: 'make',
  patch: 'diff',
  svg: 'xml',
  env: 'dotenv',
  yml: 'yaml',
};

const FILENAME_ALIASES: Record<string, BundledLanguage> = {
  dockerfile: 'docker',
  makefile: 'make',
  gnumakefile: 'make',
  'cmakelists.txt': 'cmake',
  gemfile: 'ruby',
  rakefile: 'ruby',
  podfile: 'ruby',
  vagrantfile: 'ruby',
  justfile: 'just',
};

const KNOWN_LANGS = bundledLanguages as Record<string, () => Promise<unknown>>;

/** Maps a fence tag ("ts", "dockerfile") or file path ("src/app.tsx", "Dockerfile") to a Shiki language id. */
export function languageFor(tagOrPath: string | undefined): string | undefined {
  if (!tagOrPath) return undefined;
  const trimmed = tagOrPath.trim();
  if (!trimmed) return undefined;

  const base = trimmed.includes('/')
    ? (trimmed.split('/').pop() ?? trimmed)
    : trimmed;

  const baseLower = base.toLowerCase();

  if (Object.hasOwn(FILENAME_ALIASES, baseLower)) {
    return FILENAME_ALIASES[baseLower];
  }

  if (baseLower.startsWith('.env')) return 'dotenv';

  let key: string;

  if (trimmed.includes('/') || trimmed.includes('.')) {
    const dot = baseLower.lastIndexOf('.');
    if (dot < 0) return undefined;
    key = baseLower.slice(dot + 1);
  } else {
    key = baseLower;
  }

  if (!key) return undefined;
  if (Object.hasOwn(EXTRA_ALIASES, key)) return EXTRA_ALIASES[key];
  if (Object.hasOwn(KNOWN_LANGS, key)) return key;

  return undefined;
}

/** Returns false for huge or minified single-line blobs that could stall regex-based tokenization. */
export function isSafeToHighlight(code: string): boolean {
  if (code.length === 0 || code.length > MAX_HIGHLIGHT_CHARS) return false;
  let lineStart = 0;

  for (let i = 0; i <= code.length; i++) {
    if (i === code.length || code.charCodeAt(i) === 10) {
      if (i - lineStart > MAX_HIGHLIGHT_LINE_CHARS) return false;
      lineStart = i + 1;
    }
  }

  return true;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tokenClassFor(
  color: string | undefined,
  fontStyle: number | undefined,
): string | undefined {
  const lower = color?.toLowerCase();
  const base =
    lower && Object.hasOwn(COLOR_TO_CLASS, lower)
      ? COLOR_TO_CLASS[lower]
      : undefined;

  const italic = fontStyle !== undefined && (fontStyle & 1) !== 0;
  const bold = fontStyle !== undefined && (fontStyle & 2) !== 0;

  if (!base && !italic && !bold) return undefined;
  if (base && !italic && !bold) return base;

  const parts: string[] = [];
  if (base) parts.push(base);
  if (italic && base !== 'tk-cmt') parts.push('tk-italic');
  if (bold) parts.push('tk-bold');

  return parts.join(' ');
}

interface CacheEntry {
  tokens: HighlightToken[][];
  htmlLines: string[];
  chars: number;
}

const cache = new Map<string, CacheEntry>();
let cacheChars = 0;

function cacheKey(lang: string, code: string): string {
  return `${lang}\0${code}`;
}

function getCached(lang: string, code: string): CacheEntry | undefined {
  const key = cacheKey(lang, code);
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);

  return hit;
}

function putCached(lang: string, code: string, entry: CacheEntry): void {
  if (entry.chars > MAX_CACHE_CHARS) return;
  const key = cacheKey(lang, code);
  const existing = cache.get(key);

  if (existing) {
    cacheChars -= existing.chars;
    cache.delete(key);
  }

  cache.set(key, entry);
  cacheChars += entry.chars;

  while (cache.size > MAX_CACHE_ENTRIES || cacheChars > MAX_CACHE_CHARS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    if (removed) cacheChars -= removed.chars;
  }
}

let highlighter: HighlighterCore | null = null;
let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();
const loadingLangs = new Map<string, Promise<boolean>>();

function ensureHighlighter(): Promise<HighlighterCore> {
  if (highlighter) return Promise.resolve(highlighter);

  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [SEMANTIC_THEME],
      langs: [],
      engine: createJavaScriptRegexEngine({forgiving: true}),
    }).then(instance => {
      highlighter = instance;

      return instance;
    });
  }

  return highlighterPromise;
}

async function ensureLanguage(lang: string): Promise<boolean> {
  if (loadedLangs.has(lang) && highlighter) return true;
  if (!Object.hasOwn(KNOWN_LANGS, lang)) return false;
  const loader = KNOWN_LANGS[lang]!;

  const inflight = loadingLangs.get(lang);
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const [hl, grammar] = await Promise.all([ensureHighlighter(), loader()]);

      if (!loadedLangs.has(lang)) {
        await hl.loadLanguage(
          grammar as Parameters<HighlighterCore['loadLanguage']>[0],
        );

        loadedLangs.add(lang);
      }

      return true;
    } catch {
      return false;
    } finally {
      loadingLangs.delete(lang);
    }
  })();

  loadingLangs.set(lang, promise);

  return promise;
}

function tokenizeLoaded(
  hl: HighlighterCore,
  code: string,
  lang: string,
): CacheEntry {
  const rawLines = hl.codeToTokensBase(code, {
    lang,
    theme: THEME_NAME,
  });

  const tokens: HighlightToken[][] = [];
  const htmlLines: string[] = [];

  for (const rawLine of rawLines) {
    const merged: HighlightToken[] = [];
    let html = '';

    for (const t of rawLine) {
      if (!t.content) continue;
      const cls = tokenClassFor(t.color, t.fontStyle);
      const prev = merged.at(-1);

      if (prev && prev.className === cls) {
        prev.content += t.content;
      } else {
        merged.push({content: t.content, offset: t.offset, className: cls});
      }
    }

    for (const seg of merged) {
      const escaped = escapeHtml(seg.content);
      html += seg.className
        ? `<span class="${seg.className}">${escaped}</span>`
        : escaped;
    }

    tokens.push(merged);
    htmlLines.push(html);
  }

  const entry: CacheEntry = {tokens, htmlLines, chars: code.length};
  putCached(lang, code, entry);

  return entry;
}

function resolveLang(language: string | undefined): string | undefined {
  if (!language) return undefined;

  return Object.hasOwn(KNOWN_LANGS, language)
    ? language
    : languageFor(language);
}

/** Synchronously returns highlighted HTML lines when cached or when the grammar is already loaded. */
export function highlightLinesSync(
  code: string,
  language: string | undefined,
): string[] | null {
  const lang = resolveLang(language);
  if (!lang || !isSafeToHighlight(code)) return null;

  const hit = getCached(lang, code);
  if (hit) return hit.htmlLines;

  if (!highlighter || !loadedLangs.has(lang)) return null;

  return tokenizeLoaded(highlighter, code, lang).htmlLines;
}

/** Asynchronously loads the language grammar if needed, then returns cached escaped HTML lines. */
export async function highlightLinesAsync(
  code: string,
  language: string | undefined,
): Promise<string[] | null> {
  const lang = resolveLang(language);
  if (!lang || !isSafeToHighlight(code)) return null;

  const hit = getCached(lang, code);
  if (hit) return hit.htmlLines;

  const ready = await ensureLanguage(lang);
  if (!ready || !highlighter) return null;

  return tokenizeLoaded(highlighter, code, lang).htmlLines;
}

/** Synchronously returns token lines (for ProseMirror decorations) when cached or grammar is already loaded. */
export function highlightTokensSync(
  code: string,
  language: string | undefined,
): HighlightToken[][] | null {
  const lang = resolveLang(language);
  if (!lang || !isSafeToHighlight(code)) return null;

  const hit = getCached(lang, code);
  if (hit) return hit.tokens;

  if (!highlighter || !loadedLangs.has(lang)) return null;

  return tokenizeLoaded(highlighter, code, lang).tokens;
}

/** Asynchronously loads the language grammar if needed, then returns token lines for ProseMirror decorations. */
export async function highlightTokensAsync(
  code: string,
  language: string | undefined,
): Promise<HighlightToken[][] | null> {
  const lang = resolveLang(language);
  if (!lang || !isSafeToHighlight(code)) return null;

  const hit = getCached(lang, code);
  if (hit) return hit.tokens;

  const ready = await ensureLanguage(lang);
  if (!ready || !highlighter) return null;

  return tokenizeLoaded(highlighter, code, lang).tokens;
}

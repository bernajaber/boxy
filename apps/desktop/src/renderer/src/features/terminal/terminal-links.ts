import type {ILink, ILinkProvider, Terminal} from '@xterm/xterm';

/** A parsed file-path match on a single terminal line (0-based column indices). */
export interface FileLinkMatch {
  start: number;
  end: number;
  text: string;
  path: string;
  line?: number;
}

/**
 * Matches relative or absolute file paths with an extension, optionally followed by `:line`, `:line:col`, or
 * `(line,col)`. Designed to catch compiler diagnostics, stack traces, and test runner output without colliding with
 * `http(s)://` URLs (which `WebLinksAddon` handles).
 */
const FILE_LINK_RE =
  /(?:^|[\s([{'",;=])((?:[a-zA-Z]:[\\/]|\\\\|\/|\.{1,2}[\\/]|[a-zA-Z0-9_@.-]+[\\/])[a-zA-Z0-9_@.\\/-]+\.[a-zA-Z0-9]{1,12}(?::\d+(?::\d+)?|\(\d+(?:,\s*\d+)?\))?)|(["'])((?:[a-zA-Z]:[\\/]|\\\\)[a-zA-Z0-9_@. \\/-]+\.[a-zA-Z0-9]{1,12}(?::\d+(?::\d+)?|\(\d+(?:,\s*\d+)?\))?)\2/g;

const TRAILING_PUNCT = /[.,;:'")\]}]+$/;

/** Extracts clickable file path matches from a single line of terminal text. */
export function findFileLinks(line: string): FileLinkMatch[] {
  const results: FileLinkMatch[] = [];
  FILE_LINK_RE.lastIndex = 0;

  let match: RegExpExecArray | null;

  while ((match = FILE_LINK_RE.exec(line)) !== null) {
    const raw = match[1] ?? match[3];
    if (!raw) continue;

    const fullStart = match.index + match[0].indexOf(raw);

    // Skip paths that are actually part of a URL (e.g. https://example.com/foo/bar.ts).
    const before = line.slice(Math.max(0, fullStart - 12), fullStart);
    if (/:\/\/\S*$/.test(before)) continue;

    // Strip stray trailing punctuation unless it belongs to `(line,col)`.
    const hasParenLocation = /\(\d+(?:,\s*\d+)?\)$/.test(raw);
    const cleaned = hasParenLocation ? raw : raw.replace(TRAILING_PUNCT, '');
    if (!cleaned) continue;

    let path = cleaned;
    let lineNum: number | undefined;

    const colonMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(cleaned);

    if (colonMatch) {
      path = colonMatch[1]!;
      lineNum = Number(colonMatch[2]);
    } else {
      const parenMatch = /^(.*)\((\d+)(?:,\s*\d+)?\)$/.exec(cleaned);

      if (parenMatch) {
        path = parenMatch[1]!;
        lineNum = Number(parenMatch[2]);
      }
    }

    // Ignore version-like strings (e.g. `foo/1.2.3`) where the "extension" is purely numeric.
    const ext = path.slice(path.lastIndexOf('.') + 1);
    if (/^\d+$/.test(ext)) continue;

    results.push({
      start: fullStart,
      end: fullStart + cleaned.length,
      text: cleaned,
      path,
      ...(lineNum !== undefined ? {line: lineNum} : {}),
    });
  }

  return results;
}

/** Whether the platform's primary link-activation modifier (Cmd on macOS, Ctrl elsewhere) is pressed. */
function isLinkModifierPressed(event: MouseEvent, mac: boolean): boolean {
  return mac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

/** Opens an `http:` or `https:` URL from a terminal link when clicked with Cmd/Ctrl. */
export function openTerminalUrl(
  event: MouseEvent,
  uri: string,
  mac: boolean,
): void {
  if (!isLinkModifierPressed(event, mac)) return;
  if (!/^https?:\/\//i.test(uri)) return;
  window.open(uri, '_blank', 'noopener,noreferrer');
}

/** Registers Cmd/Ctrl+click links for file paths (`path`, `path:line`, `path:line:col`) inside an xterm instance. */
export function createFileLinkProvider(
  terminal: Terminal,
  mac: boolean,
  onOpenFile: (path: string, line?: number) => void,
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const line = terminal.buffer.active.getLine(bufferLineNumber - 1);

      if (!line) {
        callback(undefined);

        return;
      }

      const text = line.translateToString(true);
      const matches = findFileLinks(text);

      if (matches.length === 0) {
        callback(undefined);

        return;
      }

      const links: ILink[] = matches.map(m => ({
        range: {
          start: {x: m.start + 1, y: bufferLineNumber},
          end: {x: m.end, y: bufferLineNumber},
        },
        text: m.text,
        activate(event) {
          if (!isLinkModifierPressed(event, mac)) return;
          onOpenFile(m.path, m.line);
        },
      }));

      callback(links);
    },
  };
}

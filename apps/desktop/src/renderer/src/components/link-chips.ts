import {type ClipboardEvent, type RefObject, useEffect} from 'react';

import {serializeFileChipFragment} from '@/features/comments/reply-copy';

/**
 * A short label for a link: its page title when known, else the domain and a short path, e.g. `eu.hex.tech/…/logic`.
 * The full URL is never replaced in what's sent or stored; this only changes how it's shown.
 */
export function linkLabel(url: string, title?: string): string {
  if (title?.trim()) return title.trim();
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return url;
  }

  const host = parsed.hostname.replace(/^www\./, '');
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return host;
  let last = segments[segments.length - 1] ?? '';

  try {
    last = decodeURIComponent(last);
  } catch {
    // Keep the raw segment.
  }

  if (last.length > 28) last = `${last.slice(0, 27)}…`;

  return segments.length === 1 ? `${host}/${last}` : `${host}/…/${last}`;
}

/** Classes shared by the chip in sent messages and the one built in the composer, so both look the same. */
export const linkChipClass = {
  // Plain inline, so it never copies as separate lines. Native selection would only paint its text and leave the icon
  // and padding as gaps, so that's hidden and the whole chip takes the selection colour instead while the selection
  // covers it (useChipSelection sets data-selected). Copying gives the full URL (copyWithUrls).
  root: 'group/chip relative inline cursor-pointer rounded-[6px] box-decoration-clone bg-blue-500/10 px-1.5 align-baseline text-blue-600 no-underline transition-colors duration-(--duration-fast) hover:bg-blue-500/15 dark:text-blue-400 selection:bg-transparent data-selected:bg-(--color-selection) data-selected:text-ink',
  icon: 'mr-1 inline-block -translate-y-px align-middle opacity-80',
  label: 'underline decoration-blue-500/50 decoration-1 underline-offset-[3px]',
  arrow: 'ml-1 text-[0.85em]',
};

// Sent image chips (data-image-text) and short file chips (data-file-path) copy as their full value.
const CHIP_SELECTOR =
  '[data-link-url], [data-url], [data-image-text], [data-file-path]';

const chipUrl = (chip: HTMLElement) =>
  chip.dataset.linkUrl ??
  chip.dataset.url ??
  chip.dataset.imageText ??
  chip.dataset.filePath ??
  '';

/** Plain text of the selection inside `root`, with every link chip it touches written as its full URL. */
function selectedTextWithUrls(root: HTMLElement): string | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0)
    return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;

  const common = range.commonAncestorContainer;
  const inside = (
    common instanceof HTMLElement ? common : common.parentElement
  )?.closest<HTMLElement>(CHIP_SELECTOR);

  if (inside) return chipUrl(inside);

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < selection.rangeCount; i++)
    fragment.append(selection.getRangeAt(i).cloneContents());
  // A chip cut by the selection's edge is cloned with its attributes, so it still gives the whole URL.
  for (const chip of fragment.querySelectorAll<HTMLElement>(CHIP_SELECTOR))
    chip.replaceWith(chipUrl(chip));
  for (const button of fragment.querySelectorAll('button')) button.remove();

  return fragment.textContent ?? '';
}

/** onCopy for a box holding link chips: copies plain text with the chips' full URLs. */
export function copyWithUrls(e: ClipboardEvent<HTMLElement>): boolean {
  const text = selectedTextWithUrls(e.currentTarget);
  if (text === null) return false;
  e.preventDefault();
  e.clipboardData.setData('text/plain', text);

  return true;
}

/**
 * Fallback onCopy for Markdown rendered outside a transcript reply: expands shortened file chips
 * to their full path only when the selection touches one, leaving native copy untouched otherwise.
 */
export function copyFilePaths(e: ClipboardEvent<HTMLElement>): boolean {
  if (e.defaultPrevented || e.currentTarget.closest('[data-quote="reply"]'))
    return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0)
    return false;
  const range = selection.getRangeAt(0);
  if (!e.currentTarget.contains(range.commonAncestorContainer)) return false;

  const common = range.commonAncestorContainer;
  const inside = (
    common instanceof HTMLElement ? common : common.parentElement
  )?.closest<HTMLElement>('[data-file-path]');

  if (inside?.dataset.filePath) {
    e.preventDefault();
    e.clipboardData.setData('text/plain', inside.dataset.filePath);

    return true;
  }

  const serialized = serializeFileChipFragment(range);
  if (!serialized?.plain) return false;

  e.preventDefault();
  e.clipboardData.setData('text/plain', serialized.plain);
  e.clipboardData.setData('text/html', serialized.html);

  return true;
}

/**
 * Marks the link chips inside `ref` that the selection covers, so each takes the selection colour whole. `also` adds
 * other chips that should, e.g. the composer's image chips.
 */
export function useChipSelection(
  ref: RefObject<HTMLElement | null>,
  also?: string,
): void {
  useEffect(() => {
    const update = () => {
      const root = ref.current;
      if (!root) return;
      const selection = window.getSelection();
      const active = !!selection && !selection.isCollapsed;

      const selector = also ? `${CHIP_SELECTOR}, ${also}` : CHIP_SELECTOR;

      for (const chip of root.querySelectorAll<HTMLElement>(selector)) {
        chip.toggleAttribute(
          'data-selected',
          active && selection.containsNode(chip, true),
        );
      }
    };

    document.addEventListener('selectionchange', update);

    return () => document.removeEventListener('selectionchange', update);
  }, [ref, also]);
}

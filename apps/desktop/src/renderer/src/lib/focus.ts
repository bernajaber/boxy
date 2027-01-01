/** The composer's text box, marked by `composer-input.tsx`: what focus helpers and Vim-style navigation look for. */
export const COMPOSER_INPUT = '[data-composer-input]';

/** A pane's content in the thread area, marked with its id. */
export const PANE_CONTENT = '[data-pane-content]';

/** Open modal dialogs whose focus must not be stolen by background pane or transcript updates. */
export const MODAL_SELECTOR =
  '[role="dialog"][aria-modal="true"], [role="alertdialog"], [data-slot="dialog-content"]';

/** Open non-modal popups (popovers, menus, selects) whose active focus must not be stolen (e.g. model search). */
export const POPUP_SELECTOR =
  '[data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="select-content"], [role="menu"], [role="listbox"]';

function isActiveOverlayElement(el: Element): boolean {
  if (el.hasAttribute('data-closed') || el.hasAttribute('data-ending-style'))
    return false;
  if (el.closest('[inert], [hidden]')) return false;
  if (
    typeof el.getClientRects === 'function' &&
    el.getClientRects().length === 0
  )
    return false;

  return true;
}

/** True when a modal dialog is actively open (visible, non-closing, non-inert). */
export function hasOpenModal(): boolean {
  if (typeof document === 'undefined') return false;
  const nodes = document.querySelectorAll(MODAL_SELECTOR);

  for (let i = 0; i < nodes.length; i++) {
    if (isActiveOverlayElement(nodes[i]!)) return true;
  }

  return false;
}

/** True when `document.activeElement` is inside an actively open popup (e.g. model picker search bar). */
export function isFocusInOpenPopup(): boolean {
  if (typeof document === 'undefined') return false;
  const at = document.activeElement;
  if (!(at instanceof HTMLElement)) return false;
  const popup = at.closest(POPUP_SELECTOR);

  return popup !== null && isActiveOverlayElement(popup);
}

/**
 * Closes an actively focused non-modal popup (e.g. branch picker or model search) when the user explicitly
 * triggers a keyboard shortcut to switch panes, open a terminal, or focus the composer.
 */
export function dismissFocusedPopup(): void {
  if (!isFocusInOpenPopup()) return;
  const at = document.activeElement;
  if (!(at instanceof HTMLElement)) return;

  if (
    typeof KeyboardEvent === 'function' &&
    typeof at.dispatchEvent === 'function'
  ) {
    at.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  if (document.activeElement === at && typeof at.blur === 'function') {
    at.blur();
  }
}

/** True when a modal dialog is open or focus is currently inside an open popup. */
export function hasFocusProtectedOverlay(): boolean {
  return hasOpenModal() || isFocusInOpenPopup();
}

/** Focuses a pane or tab element when it comes to the front, unless a modal or focused popup is open. */
export function focusPaneElement(el: HTMLElement | null | undefined): void {
  if (el && !hasFocusProtectedOverlay()) el.focus({preventScroll: true});
}

/**
 * What a pane of the thread area shows that `el` is part of: the conversation's box or a tab's, each marked with
 * `data-pane-content` and its id. With the area split more than one is in view, and the keyboard is in one of them.
 */
export const paneContentOf = (el: Element | null): HTMLElement | null =>
  el?.closest<HTMLElement>(PANE_CONTENT) ?? null;

/**
 * Puts the keyboard in the composer inside `box` (the conversation's), after what's written there, where the typing
 * goes on. False when there's none to take it: a conversation that can't be written to.
 */
export function focusComposerIn(box: Element | null | undefined): boolean {
  const composer = box?.querySelector<HTMLElement>(COMPOSER_INPUT);
  if (!composer || composer.closest('[inert], [hidden]')) return false;

  composer.focus({preventScroll: true});
  if (typeof document !== 'undefined' && document.activeElement !== composer)
    return false;

  const selection =
    typeof window !== 'undefined' ? window.getSelection() : null;

  selection?.selectAllChildren(composer);
  selection?.collapseToEnd();

  return true;
}

/**
 * Moves focus to the chat pane's composer if it is visible and no modal dialog is open.
 * Returns true when the composer took focus.
 */
export function focusChatComposer(): boolean {
  if (typeof document === 'undefined' || hasOpenModal()) return false;
  const box = document.querySelector('[data-pane-content="chat"]');
  if (!box || box.closest('[inert], [hidden]')) return false;

  return focusComposerIn(box);
}

/**
 * Whether the user is at work outside `within`: a field or text box holds the focus with text in it, or the keyboard
 * is in another pane. There it counts whatever it's on: a terminal and an editor take their keys through a field
 * that's always empty, and a tab of that pane's strip or its close button is a press of Enter away from acting.
 */
function workingElsewhere(within: Element | null): boolean {
  if (hasOpenModal() && !within?.closest(MODAL_SELECTOR)) return true;
  if (isFocusInOpenPopup() && !within?.closest(POPUP_SELECTOR)) return true;

  const at = document.activeElement;
  if (!(at instanceof HTMLElement) || within?.contains(at)) return false;

  const pane = paneContentOf(at);
  if (pane && within && !pane.contains(within)) return true;

  // A pane's strip sits in its frame (`data-pane`), which names what the pane shows (`data-front`).
  const strip = pane
    ? undefined
    : at.closest<HTMLElement>('[data-pane]')?.dataset.front;

  if (
    strip !== undefined &&
    within &&
    paneContentOf(within)?.dataset.paneContent !== strip
  )
    return true;

  // An empty chat composer hands off to an arriving approval/question card in the same pane,
  // but any other text field (search, rename, dialog input) keeps focus even when empty.
  if (at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement)
    return !at.matches(COMPOSER_INPUT) || at.value !== '';

  if (at.isContentEditable) {
    if (!at.matches(COMPOSER_INPUT)) return true;

    return (
      at.textContent !== '' ||
      at.querySelector('[contenteditable="false"]') !== null
    );
  }

  return false;
}

/**
 * Gives the keys to something that just appeared on its own (a card the agent put in the transcript), so it can be
 * answered from the keyboard, unless the user is at work somewhere else: a half-written message keeps the focus, as
 * does a terminal or a file in the pane beside the conversation, and their Enter never lands on the card. `within`
 * is the card when `el` is a field inside it.
 */
export function focusArrived(
  el: HTMLElement | null | undefined,
  within: Element | null = el ?? null,
): void {
  if (el && !workingElsewhere(within)) el.focus({preventScroll: true});
}

let steppingSidebar = false;
let steppedSidebarRow: Element | null = null;

/**
 * Runs `open` while marking `row` as the sidebar thread row stepped to with ArrowUp/ArrowDown, so a
 * new-thread composer mounting for that row doesn't steal focus until the user presses Enter or acts elsewhere.
 */
export function stepSidebarRow(row: Element, open: () => void): void {
  steppedSidebarRow = row;
  steppingSidebar = true;

  try {
    open();
  } finally {
    steppingSidebar = false;
  }
}

/** True synchronously while ArrowUp/ArrowDown sidebar navigation is opening a row. */
export function isSteppingSidebarRow(): boolean {
  return steppingSidebar;
}

/** Clears the sidebar-stepped row marker when the user leaves keyboard stepping (e.g. Enter or New thread). */
export function clearSteppedSidebarRow(): void {
  steppedSidebarRow = null;
}

/** True when focus is still on the sidebar row last stepped to with ArrowUp/ArrowDown. */
export function isSteppedSidebarRowFocused(): boolean {
  return (
    steppedSidebarRow !== null &&
    typeof document !== 'undefined' &&
    document.activeElement === steppedSidebarRow
  );
}

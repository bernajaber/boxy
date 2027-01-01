import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  COMPOSER_INPUT,
  dismissFocusedPopup,
  focusArrived,
  focusChatComposer,
  focusPaneElement,
  hasFocusProtectedOverlay,
  hasOpenModal,
  isFocusInOpenPopup,
} from '../src/renderer/src/lib/focus.ts';

class FakeElement {
  tagName: string;
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  parent: FakeElement | null = null;
  children: FakeElement[] = [];
  isContentEditable = false;
  textContent = '';
  value = '';
  visible = true;
  focusedCount = 0;

  constructor(tagName = 'DIV') {
    this.tagName = tagName;
  }

  append(child: FakeElement) {
    child.parent = this;
    this.children.push(child);

    return child;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getClientRects(): unknown[] {
    return this.visible ? [{}] : [];
  }

  contains(other: unknown): boolean {
    let cur = other as FakeElement | null;

    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }

    return false;
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map(s => s.trim())
      .some(part => {
        const attrRegex = /\[([^=\]]+)(?:="([^"]*)")?\]/g;
        let matchedAny = false;
        let m: RegExpExecArray | null;

        while ((m = attrRegex.exec(part)) !== null) {
          matchedAny = true;
          const [, key, val] = m;
          if (!this.attrs.has(key!)) return false;
          if (val !== undefined && this.attrs.get(key!) !== val) return false;
        }

        return matchedAny;
      });
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;

    return this.parent?.closest(selector) ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];

    for (const child of this.children) {
      if (child.matches(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }

    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus() {
    this.focusedCount++;
    (
      globalThis as unknown as {
        document: {activeElement: FakeElement | null};
      }
    ).document.activeElement = this;
  }
}

class FakeInput extends FakeElement {
  constructor() {
    super('INPUT');
  }
}

class FakeTextArea extends FakeElement {
  constructor() {
    super('TEXTAREA');
  }
}

function withFakeDom(fn: (root: FakeElement) => void) {
  const prev = {
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLTextAreaElement: (globalThis as Record<string, unknown>)
      .HTMLTextAreaElement,
  };

  const root = new FakeElement('BODY');
  const doc = {
    activeElement: null as FakeElement | null,
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };

  Object.assign(globalThis, {
    document: doc,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
  });

  try {
    fn(root);
  } finally {
    Object.assign(globalThis, prev);
  }
}

test('hasOpenModal and focusPaneElement block pane focus while an active modal is open', () => {
  withFakeDom(root => {
    const pane = root.append(new FakeElement('DIV'));
    assert.equal(hasOpenModal(), false);

    focusPaneElement(pane as unknown as HTMLElement);
    assert.equal(pane.focusedCount, 1);

    const dialog = root.append(new FakeElement('DIV'));
    dialog.setAttribute('data-slot', 'dialog-content');
    assert.equal(hasOpenModal(), true);

    focusPaneElement(pane as unknown as HTMLElement);
    assert.equal(
      pane.focusedCount,
      1,
      'pane must not steal focus while modal is open',
    );
  });
});

test('hasOpenModal ignores non-modal popovers, closing dialogs, inert sheets, and hidden dialogs', () => {
  withFakeDom(root => {
    // Non-modal popover (role="dialog" without aria-modal="true", like CommentLayer)
    const commentPopover = root.append(new FakeElement('DIV'));
    commentPopover.setAttribute('role', 'dialog');
    assert.equal(hasOpenModal(), false);

    // Closing dialog during exit animation (data-closed)
    const closing = root.append(new FakeElement('DIV'));
    closing.setAttribute('data-slot', 'dialog-content');
    closing.setAttribute('data-closed', '');
    assert.equal(hasOpenModal(), false);

    // Inert mobile sheet sliding out
    const inertWrap = root.append(new FakeElement('DIV'));
    inertWrap.setAttribute('inert', '');
    const sheet = inertWrap.append(new FakeElement('DIV'));
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    assert.equal(hasOpenModal(), false);

    // Hidden dialog (display: none -> empty client rects)
    const hidden = root.append(new FakeElement('DIV'));
    hidden.setAttribute('data-slot', 'dialog-content');
    hidden.visible = false;
    assert.equal(hasOpenModal(), false);
  });
});

test('focusArrived does not steal focus when a modal dialog is open, even if its textarea is empty', () => {
  withFakeDom(root => {
    const chatPane = root.append(new FakeElement('DIV'));
    chatPane.setAttribute('data-pane-content', 'chat');
    chatPane.dataset.paneContent = 'chat';
    const card = chatPane.append(new FakeElement('DIV'));

    const dialog = root.append(new FakeElement('DIV'));
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    const feedback = dialog.append(new FakeTextArea());
    feedback.value = '';
    feedback.focus();

    focusArrived(card as unknown as HTMLElement);
    assert.equal(card.focusedCount, 0);
    assert.equal(
      (globalThis as unknown as {document: {activeElement: unknown}}).document
        .activeElement,
      feedback,
    );
  });
});

test('focusArrived hands off from an empty chat composer, but protects non-empty composer and empty non-composer inputs', () => {
  withFakeDom(root => {
    const chatPane = root.append(new FakeElement('DIV'));
    chatPane.setAttribute('data-pane-content', 'chat');
    chatPane.dataset.paneContent = 'chat';

    const composer = chatPane.append(new FakeElement('DIV'));
    composer.setAttribute('data-composer-input', '');
    composer.isContentEditable = true;
    composer.textContent = '';
    assert.equal(composer.matches(COMPOSER_INPUT), true);

    const card = chatPane.append(new FakeElement('DIV'));

    // Empty chat composer -> arriving card takes focus
    composer.focus();
    focusArrived(card as unknown as HTMLElement);
    assert.equal(card.focusedCount, 1);

    // Non-empty chat composer -> keeps focus
    composer.textContent = 'typing a message';
    composer.focus();
    focusArrived(card as unknown as HTMLElement);
    assert.equal(card.focusedCount, 1);

    // Empty sidebar search input (not the composer) -> keeps focus
    const search = root.append(new FakeInput());
    search.value = '';
    search.focus();
    focusArrived(card as unknown as HTMLElement);
    assert.equal(card.focusedCount, 1);
  });
});

test('focusPaneElement and hasFocusProtectedOverlay protect focused search inputs inside open popovers', () => {
  withFakeDom(root => {
    const pane = root.append(new FakeElement('DIV'));
    const popover = root.append(new FakeElement('DIV'));
    popover.setAttribute('data-slot', 'popover-content');
    const modelSearch = popover.append(new FakeInput());

    // Open popover without focus does not block pane focus
    assert.equal(isFocusInOpenPopup(), false);
    assert.equal(hasFocusProtectedOverlay(), false);
    focusPaneElement(pane as unknown as HTMLElement);
    assert.equal(pane.focusedCount, 1);

    // Typing in the model picker search input blocks pane focus theft
    modelSearch.focus();
    assert.equal(hasOpenModal(), false);
    assert.equal(isFocusInOpenPopup(), true);
    assert.equal(hasFocusProtectedOverlay(), true);
    focusPaneElement(pane as unknown as HTMLElement);
    assert.equal(
      pane.focusedCount,
      1,
      'pane must not steal focus from focused popover search input',
    );

    // Explicit pane switch dismisses the focused popup so focus transfers cleanly
    (modelSearch as unknown as {blur: () => void}).blur = () => {
      (
        globalThis as unknown as {document: {activeElement: unknown}}
      ).document.activeElement = null;
    };

    dismissFocusedPopup();
    assert.equal(isFocusInOpenPopup(), false);
    focusPaneElement(pane as unknown as HTMLElement);
    assert.equal(pane.focusedCount, 2);

    // Closing popover also unblocks pane focus
    modelSearch.focus();
    popover.setAttribute('data-closed', '');
    assert.equal(isFocusInOpenPopup(), false);
    focusPaneElement(pane as unknown as HTMLElement);
    assert.equal(pane.focusedCount, 3);
  });
});

test('focusChatComposer focuses the visible chat composer and skips inert panes or open modals', () => {
  withFakeDom(root => {
    const chatPane = root.append(new FakeElement('DIV'));
    chatPane.setAttribute('data-pane-content', 'chat');
    const composer = chatPane.append(new FakeElement('DIV'));
    composer.setAttribute('data-composer-input', '');

    assert.equal(focusChatComposer(), true);
    assert.equal(composer.focusedCount, 1);
    assert.equal(document.activeElement, composer);

    // Covered chat pane (marked inert) must not steal focus.
    chatPane.setAttribute('inert', '');
    assert.equal(focusChatComposer(), false);
    assert.equal(composer.focusedCount, 1);

    // Uncovered again, but a modal dialog is open.
    chatPane.attrs.delete('inert');
    const dialog = root.append(new FakeElement('DIV'));
    dialog.setAttribute('data-slot', 'dialog-content');
    assert.equal(focusChatComposer(), false);
    assert.equal(composer.focusedCount, 1);
  });
});

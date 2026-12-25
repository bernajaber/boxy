/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * The page of page.ts with the real Monaco in it. happy-dom lays nothing out, so an element is where its inline `top`
 * and `height` put it, which is how Monaco places all it draws.
 */
import {registerHooks} from 'node:module';

import './page.ts';

// Without Vite there are no styles, and no worker: Monaco then works the diffs out in the page.
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.endsWith('?worker')
      ? {url: 'file:///no-worker.css', shortCircuit: true}
      : next(specifier, context),
  load: (url, context, next) =>
    url.endsWith('.css')
      ? {
          format: 'module',
          source: 'export default undefined',
          shortCircuit: true,
        }
      : next(url, context),
});

export const LINE = 20;
export const VIEW = 800;
/** Where the page starts the diff, below its toolbar and the file's header. */
export const START = 100;

export const layout = {
  start: START,
  /** The tab the diff is in isn't the one shown. */
  hidden: false,
};

export const scroller = () => document.getElementById('scroller')!;

export function scrollTo(top: number): void {
  scroller().scrollTop = top;
  scroller().dispatchEvent(new window.Event('scroll'));
}

/** An element's top in the window: the tops up to the diff, the diff's own place, and the page's scroll. */
export function topOf(el: Element): number {
  let top = layout.start - scroller().scrollTop;

  for (
    let at: HTMLElement | null = el as HTMLElement;
    at;
    at = at.parentElement
  )
    top += parseFloat(at.style.top) || 0;

  return top;
}

const observers = new Set<() => void>();

/** Tells what watches how much of an element shows that it changed, as when a diff moves without a scroll. */
export const moved = () => {
  for (const tell of observers) tell();
};

const {prototype} = window.HTMLElement;

Object.defineProperties(prototype, {
  clientWidth: {get: () => (layout.hidden ? 0 : 900)},
  clientHeight: {
    get(this: HTMLElement) {
      return this.id === 'scroller' ? VIEW : parseFloat(this.style.height) || 0;
    },
  },
});

Object.assign(prototype, {
  getBoundingClientRect(this: HTMLElement) {
    const height = this.matches('.view-line') ? LINE : this.clientHeight;

    return layout.hidden
      ? new window.DOMRect()
      : new window.DOMRect(0, topOf(this), 900, height);
  },
  scrollIntoView(this: HTMLElement) {
    scrollTo(scroller().scrollTop + topOf(this) - VIEW / 2);
  },
});

// happy-dom puts what goes after an element in reverse order, and Monaco finds its lines by their order.
const insert = window.Element.prototype.insertAdjacentHTML;

window.Element.prototype.insertAdjacentHTML = function (where, html) {
  if (where !== 'afterend') return insert.call(this, where, html);
  const added = document.createElement('div');
  added.innerHTML = html;
  this.after(...added.childNodes);
};

// With a screen reader Monaco measures where a line wraps this way: nothing does here.
window.Range.prototype.getClientRects = () =>
  [new window.DOMRect()] as unknown as DOMRectList;

// Monaco measures characters with it, and the app reads its theme's colours.
Object.assign(window.HTMLCanvasElement.prototype, {
  getContext: () => ({
    measureText: () => ({width: 8}),
    clearRect() {},
    fillRect() {},
    getImageData: () => ({data: [0, 0, 0, 255]}),
  }),
});

// Monaco looks after its worker for as long as the page lives, which would be forever here.
const every = setInterval;
const setIdleInterval = (...args: Parameters<typeof every>) =>
  every(...args).unref();

const idle = {
  setInterval: setIdleInterval,
  // The page is never idle, so nothing is built ahead.
  requestIdleCallback: () => 0,
  cancelIdleCallback() {},
};

Object.assign(window, idle, {innerHeight: VIEW});

Object.assign(globalThis, idle, {
  // Everything it watches shows.
  IntersectionObserver: class {
    private readonly targets = new Set<Element>();
    constructor(private readonly changed: (entries: object[]) => void) {}
    private readonly tell = () =>
      this.changed(
        [...this.targets].map(target => ({target, isIntersecting: true})),
      );
    observe(target: Element) {
      this.targets.add(target);
      observers.add(this.tell);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      observers.delete(this.tell);
    }
  },
});

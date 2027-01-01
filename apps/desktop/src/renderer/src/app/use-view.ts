import {useEffect, useReducer} from 'react';

import {type HubView, isHubView} from '@/features/hub';
import {PROJECT_TABS, type ProjectTabId} from '@/features/workspaces';
import {useStableCallback} from '@/lib/hooks';
import {leaveBlocked} from '@/lib/unsaved-changes';

import {leavesProject} from './leaves-project';

/** Which project page is open. `workspaceId` is null while creating one. */
interface ProjectEditor {
  workspaceId: string | null;
  tab: ProjectTabId;
}

/** What the thread area shows when nothing covers it: the conversation, or one of its pages. */
export type ThreadPage =
  | {kind: 'conversation'}
  /** `all`: every uncommitted file in the checkout, not only the thread's, as Source Control's "View all" opens it. */
  | {kind: 'changes'; all?: true}
  | {kind: 'context'}
  | {kind: 'new-artifact'}
  /** The conflicts page of one checkout (by `placeKey`); it shows while that checkout is in view. */
  | {kind: 'conflicts'; place: string};

/** A page shown over the thread. Closing it shows what's under it. */
export type Cover =
  | {kind: 'hub'; hub: HubView}
  | {kind: 'usage'}
  | {kind: 'workspace'; editor: ProjectEditor}
  | {
      kind: 'rail';
      page: 'settings' | 'memory' | 'scratchpad' | 'todos' | 'bots' | 'threads';
    }
  | {kind: 'mod'; modId: string; pageId: string};

/**
 * Where the user is: the thread's page, the pages covering it (bottom to top, at most one of each kind, in the order
 * of `RANK`), and the tab in front of the thread area (null for the page itself).
 */
export interface View {
  page: ThreadPage;
  covers: Cover[];
  tab: string | null;
  /** The page stays open, as a tab of its own, while the conversation shows in front of it. */
  behind?: boolean;
  /**
   * A second page kept open, as a tab of its own, behind `page`. Code review stays open while another page (a new
   * artefact, context, conflicts) opens over it, so one of the two is always code review.
   */
  under?: ThreadPage;
}

/** Covers stack from the thread upwards, with Usage over the page it was opened from. */
const RANK: Record<Cover['kind'], number> = {
  hub: 0,
  usage: 4,
  workspace: 2,
  rail: 3,
  mod: 3,
};

const CONVERSATION: ThreadPage = {kind: 'conversation'};

export type ViewAction =
  /** Opens a cover over what's under it. Covers above it close, and so does usage, which only ever sits on top. */
  | {type: 'cover'; cover: Cover}
  | {type: 'uncover'; kind: Cover['kind']}
  /** Closes every cover, back to the thread. */
  | {type: 'leave'}
  /** Closes every cover and the thread's page, back to the conversation (keeping any tab in front). */
  | {type: 'to-thread'}
  | {type: 'open-page'; page: ThreadPage}
  | {type: 'close-page'; kind: ThreadPage['kind']}
  /**
   * Another thread was shown: its conversation comes to the front, or `page` when the thread had one open (code review
   * stays open until it's closed, so coming back shows it as it was left). Covers stay only when `keepCovers`.
   */
  | {
      type: 'thread-shown';
      keepCovers: boolean;
      tab?: string | null;
      page?: ThreadPage;
      behind?: boolean;
    }
  | {type: 'tab'; tab: string | null; behind?: boolean}
  /** The conversation to the front, keeping its page open behind it. */
  | {type: 'chat'}
  /** The open page to the front, over the conversation and any tab; `kind` picks the page kept under it. */
  | {type: 'show-page'; kind?: ThreadPage['kind']}
  | {type: 'restore'; view: View};

const isOpen = (p: ThreadPage | undefined): p is ThreadPage =>
  p !== undefined && p.kind !== 'conversation';

/** Opens `page` in front. Code review stays open under any other page, and the page in front stays under it. */
function openPage(view: View, page: ThreadPage): View {
  const others = [view.page, view.under].filter(
    (p): p is ThreadPage => isOpen(p) && p.kind !== page.kind,
  );

  const under =
    page.kind === 'changes'
      ? others[0]
      : others.find(p => p.kind === 'changes');

  return {...view, page, under, tab: null, behind: false};
}

/** Closes a page; when it was the one in front, the page under it takes its place, where it was. */
function closePage(view: View, kind: ThreadPage['kind']): View {
  if (view.under?.kind === kind) return {...view, under: undefined};
  if (view.page.kind !== kind) return view;
  const page = view.under ?? CONVERSATION;

  return {
    ...view,
    page,
    under: undefined,
    behind: isOpen(page) && !!view.behind,
  };
}

/**
 * Back and Forward. History keeps code review and context; the conflicts page isn't a place to go back to, and the
 * new-artefact page stays open under whatever comes back, unless one of those takes its place.
 */
function restoreView(view: View, back: View): View {
  const kept = (p: ThreadPage | undefined) =>
    p?.kind === 'changes' || p?.kind === 'context' ? p : undefined;

  const page: ThreadPage =
    kept(back.page) ??
    (view.page.kind === 'new-artifact' ? view.page : CONVERSATION);

  const under = kept(back.under);

  // Code review kept under a page history doesn't keep comes back on its own, behind the conversation.
  if (under && page.kind === 'conversation')
    return {...back, page: under, under: undefined, behind: true};

  return {
    ...back,
    page,
    under: under?.kind === page.kind ? undefined : under,
    behind: page.kind !== 'conversation' && !!back.behind,
  };
}

export function viewReducer(view: View, action: ViewAction): View {
  switch (action.type) {
    case 'cover': {
      const rank = RANK[action.cover.kind];
      const below = view.covers.filter(
        c => RANK[c.kind] < rank && c.kind !== 'usage',
      );

      return {...view, covers: [...below, action.cover]};
    }

    case 'uncover':
      return view.covers.some(c => c.kind === action.kind)
        ? {...view, covers: view.covers.filter(c => c.kind !== action.kind)}
        : view;

    case 'leave':
      return view.covers.length ? {...view, covers: []} : view;

    // Back to the thread from the palette or the sidebar's checkout actions. Bots stays, as it
    // did; opening another thread closes it anyway. Context closes; code review stays open: it's left only by
    // closing it, committing or sending the review.
    case 'to-thread': {
      const left = closePage(
        {...view, covers: view.covers.filter(c => c.kind === 'hub')},
        'context',
      );

      // Code review that was under the context page stays open behind the conversation the user went back to.
      return view.page.kind === 'context' && isOpen(left.page)
        ? {...left, behind: true}
        : left;
    }

    case 'open-page':
      // A page of the conversation brings it to the front, over any tab.
      return openPage(view, action.page);

    case 'close-page':
      return closePage(view, action.kind);

    case 'thread-shown': {
      const page = action.page ?? CONVERSATION;

      return {
        page,
        covers: action.keepCovers ? view.covers : [],
        tab: action.tab ?? null,
        behind: page.kind !== 'conversation' && !!action.behind,
      };
    }

    case 'tab': {
      const behind = action.behind ? true : view.behind;

      return view.tab === action.tab && view.behind === behind
        ? view
        : {...view, tab: action.tab, behind};
    }

    case 'chat':
      return {
        ...view,
        tab: null,
        behind: view.page.kind !== 'conversation',
      };

    case 'show-page':
      return view.under && action.kind === view.under.kind
        ? openPage(view, view.under)
        : {...view, tab: null, behind: false};

    case 'restore':
      return restoreView(view, action.view);
  }
}

/** The cover of a kind, if it's open (in front or under another). */
export function coverOf<K extends Cover['kind']>(
  view: View,
  kind: K,
): Extract<Cover, {kind: K}> | undefined {
  return view.covers.find(
    (c): c is Extract<Cover, {kind: K}> => c.kind === kind,
  );
}

/** The cover in front, if any. */
export const frontCover = (view: View): Cover | undefined => view.covers.at(-1);

// Remembered so a refresh stays where the user was. The conflicts and new-artifact pages belong to the moment and
// aren't kept, nor is the tab, which the thread's tabs restore on their own.
const KEY = 'rokura.view';

/** Where each part of the view was kept before it was one value; read once, then dropped. */
const LEGACY = {
  settings: 'rokura.showSettings',
  railPage: 'rokura.railPage',
  usage: 'rokura.showUsage',
  hub: 'rokura.hub',
  editor: 'rokura.projectEditor',
  changes: 'rokura.changesPage',
  context: 'rokura.contextPage',
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;

function normalizeEditor(v: unknown): ProjectEditor | null {
  if (!isRecord(v)) return null;
  const workspaceId = v.workspaceId !== undefined ? v.workspaceId : v.projectId;

  if (
    (workspaceId === null || typeof workspaceId === 'string') &&
    PROJECT_TABS.some(t => t.id === v.tab)
  ) {
    return {workspaceId, tab: v.tab as ProjectEditor['tab']};
  }

  return null;
}

function normalizeCover(v: unknown): Cover | null {
  if (!isRecord(v)) return null;

  switch (v.kind) {
    case 'hub':
      return v.hub && isHubView(v.hub) ? {kind: 'hub', hub: v.hub} : null;
    case 'usage':
      return {kind: 'usage'};
    case 'workspace':

    case 'project': {
      const editor = normalizeEditor(v.editor);

      return editor ? {kind: 'workspace', editor} : null;
    }

    case 'rail':
      return v.page === 'settings' ||
        v.page === 'memory' ||
        v.page === 'scratchpad' ||
        v.page === 'todos' ||
        v.page === 'bots' ||
        v.page === 'threads'
        ? {kind: 'rail', page: v.page}
        : null;
    case 'mod':
      return typeof v.modId === 'string' && typeof v.pageId === 'string'
        ? {kind: 'mod', modId: v.modId, pageId: v.pageId}
        : null;
    default:
      return null;
  }
}

const isStoredPage = (v: unknown): v is ThreadPage =>
  isRecord(v) &&
  (v.kind === 'conversation' || v.kind === 'changes' || v.kind === 'context');

function parse(raw: string | null): unknown {
  if (raw === null) return undefined;

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** The view as the separate keys had it, so updating doesn't lose the page the user was on. */
function readLegacy(): View {
  const read = (key: string) => parse(localStorage.getItem(key));
  const covers: Cover[] = [];
  const hub = read(LEGACY.hub);
  if (hub && isHubView(hub)) covers.push({kind: 'hub', hub});
  if (read(LEGACY.usage) === true) covers.push({kind: 'usage'});
  const editor = normalizeEditor(read(LEGACY.editor));
  if (editor) covers.push({kind: 'workspace', editor});

  if (read(LEGACY.settings) === true)
    covers.push({
      kind: 'rail',
      page: read(LEGACY.railPage) === 'memory' ? 'memory' : 'settings',
    });

  // Code review and context were each a flag; context drew over code review.
  const page: ThreadPage =
    localStorage.getItem(LEGACY.context) === '1'
      ? {kind: 'context'}
      : localStorage.getItem(LEGACY.changes) === '1'
        ? {kind: 'changes'}
        : CONVERSATION;

  for (const key of Object.values(LEGACY)) localStorage.removeItem(key);

  return {page, covers, tab: null};
}

function readView(): View {
  const stored = parse(localStorage.getItem(KEY));

  if (
    isRecord(stored) &&
    isStoredPage(stored.page) &&
    Array.isArray(stored.covers)
  ) {
    // A page the app no longer has (the Inbox) is dropped on its own, keeping the rest of where the user was.
    const covers = (stored.covers as unknown[])
      .map(normalizeCover)
      .filter((c): c is Cover => c !== null)
      .sort((a, b) => RANK[a.kind] - RANK[b.kind]);

    return {page: stored.page, covers, tab: null};
  }

  return readLegacy();
}

function writeView(view: View) {
  // Code review under a page that isn't kept is kept on its own.
  const under = view.under?.kind === 'changes' ? view.under : CONVERSATION;
  const page = isStoredPage(view.page) ? view.page : under;

  if (page.kind === 'conversation' && view.covers.length === 0)
    localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, JSON.stringify({page, covers: view.covers}));
}

type Then = () => void;

/**
 * Moves the view, then runs `then`. Answers whether it went ahead: false when it would close a page that keeps the user
 * there for now, as one with unsaved changes does. Once the user agrees to leave, it moves and runs `then` after all.
 */
type Navigate = (action: ViewAction, then?: Then) => boolean | undefined;

/** The app's view and how it moves, remembered across a refresh. */
export function useView(): [View, Navigate] {
  const [view, dispatch] = useReducer(viewReducer, undefined, readView);
  useEffect(() => writeView(view), [view]);

  // The one leave guard: anything that would close the project page waits for it to agree.
  const navigate = useStableCallback((action: ViewAction, then?: Then) => {
    // The thread already switched underneath, so confirming only closes the page: replaying it would
    // reset whatever page opened under it meanwhile (artefacts, terminal) back to the conversation.
    const shown = action.type === 'thread-shown';

    const proceed = () => {
      dispatch(shown ? {type: 'leave'} : action);
      then?.();
    };

    if (
      leavesProject(view, viewReducer(view, action)) &&
      leaveBlocked(proceed)
    ) {
      // The page stays in front until the user decides.
      if (shown) dispatch({...action, keepCovers: true});

      return false;
    }

    dispatch(action);
    then?.();

    return true;
  });

  return [view, navigate];
}

import {randomUUID} from 'node:crypto';

import {HOST_TERMINAL_PREFIX} from '@n8n-werk/protocol/host-api/capabilities';
import type {
  PlaceTabs,
  TerminalSnapshot,
  TerminalTab,
  ToolTab,
} from '@n8n-werk/protocol/host-api/types';

import {CredentialRequests, gitCredentialEnv, newNonce} from './git-credential';
import type {Shell, ShellOpener} from './shells';

/** What a shell printed is kept up to this many characters, so a tab shown again later has recent output. */
const MAX_BUFFER = 256 * 1024;
/** How far past MAX_BUFFER the buffer may grow before it's cut back, so it's copied once per this many characters. */
const BUFFER_SLACK = 64 * 1024;
/** How long output waits to go out together: about a frame. A busy shell prints thousands of small chunks. */
const SEND_MS = 16;

/** What the machine's shell gets beyond its own login environment. */
const TERMINAL_ENV = {
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  TERM_PROGRAM: 'Boxy',
};

export interface HostPlace {
  workspaceId: string;
  worktreeId: string | null;
}

/** Where a tab's shell runs and how to start one there. */
export interface ShellTarget {
  folder: {name: string; path: string};
  open: ShellOpener;
  /** The GitHub token, read when git asks for it; undefined when there is none. */
  gitToken: () => string | undefined;
}

export interface TerminalEvents {
  onData(id: string, data: string, end: number): void;
  onExit(id: string, exitCode: number): void;
  onTabs(tabs: PlaceTabs): void;
}

interface Running {
  id: string;
  target: ShellTarget;
  shell: Shell | null;
  /** Opening on the machine; it may have to wake first. */
  opening: boolean;
  /** The latest size asked for while opening, passed on once the shell is there. */
  size: {cols: number; rows: number} | null;
  exited: boolean;
  buffer: string;
  end: number;
  unsent: string;
  timer: NodeJS.Timeout | null;
}

const key = (p: HostPlace) => `${p.workspaceId}\0${p.worktreeId ?? ''}`;

/**
 * Terminal tabs whose shells run on a machine the host reaches (a project's cloud machine), and the shells. Any client
 * of the host sees the same tabs and output: one shell, many viewers, each lining a snapshot up with what's pushed
 * after it. Shells on the desktop's own computer stay with the desktop app; these are the host's.
 *
 * Git in these shells signs in to GitHub through the host (see git-credential.ts): the token is never on the machine.
 */
export class HostTerminals {
  private readonly shells = new Map<string, Running>();
  private readonly places = new Map<
    string,
    {place: HostPlace; tabs: ToolTab[]}
  >();

  constructor(private readonly events: TerminalEvents) {}

  list(place: HostPlace): ToolTab[] {
    return this.places.get(key(place))?.tabs ?? [];
  }

  /** A new terminal tab for `owner`'s thread; its shell starts once the tab reports its size. */
  openTerminal(
    place: HostPlace,
    target: ShellTarget,
    owner: string,
  ): TerminalTab {
    const tabs = this.list(place);
    const {folder} = target;
    const same = tabs.filter(
      t =>
        t.kind === 'terminal' &&
        t.owner === owner &&
        t.folder.path === folder.path,
    ).length;

    const tab: TerminalTab = {
      kind: 'terminal',
      id: randomUUID(),
      owner,
      title: same ? `${folder.name} ${same + 1}` : folder.name,
      folder,
      terminalId: this.start(target),
      exited: false,
    };

    this.set(place, [...tabs, tab]);

    return tab;
  }

  restart(place: HostPlace, id: string, target: ShellTarget): ToolTab {
    const tab = this.find(place, id);
    if (tab.kind !== 'terminal') return tab;
    const next: TerminalTab = {
      ...tab,
      terminalId: this.start(target),
      exited: false,
    };

    this.close(tab.terminalId);
    this.set(
      place,
      this.list(place).map(t => (t.id === id ? next : t)),
    );

    return next;
  }

  rename(place: HostPlace, id: string, title: string): void {
    this.find(place, id);
    this.set(
      place,
      this.list(place).map(t => (t.id === id ? {...t, title} : t)),
    );
  }

  closeTab(place: HostPlace, id: string): void {
    const tab = this.list(place).find(t => t.id === id);
    if (!tab) return;
    if (tab.kind === 'terminal') this.close(tab.terminalId);
    this.set(
      place,
      this.list(place).filter(t => t.id !== id),
    );
  }

  adopt(place: HostPlace, from: string, to: string): void {
    const tabs = this.list(place);
    if (!tabs.some(t => t.owner === from)) return;
    this.set(
      place,
      tabs.map(t => (t.owner === from ? {...t, owner: to} : t)),
    );
  }

  closePlace(place: HostPlace): void {
    for (const t of this.list(place))
      if (t.kind === 'terminal') this.close(t.terminalId);
    if (this.places.delete(key(place)))
      this.events.onTabs({...place, placement: 'cloud', tabs: []});
  }

  closeWorkspace(workspaceId: string): void {
    for (const {place} of Array.from(this.places.values()))
      if (place.workspaceId === workspaceId) this.closePlace(place);
  }

  snapshot(id: string): TerminalSnapshot | null {
    const s = this.shells.get(id);
    if (!s) return null;
    this.send(s);

    return {data: s.buffer, end: s.end};
  }

  write(id: string, data: string): void {
    const s = this.shells.get(id);
    if (s && !s.exited) s.shell?.write(data);
  }

  clear(id: string): void {
    const s = this.shells.get(id);
    if (s) s.buffer = s.buffer.slice(s.buffer.lastIndexOf('\n') + 1);
  }

  /** The first size starts the shell, so it draws its first prompt at the width it's shown at. */
  resize(id: string, cols: number, rows: number): void {
    const s = this.shells.get(id);
    if (!s || s.exited) return;
    if (s.shell) return s.shell.resize(cols, rows);
    if (s.opening) s.size = {cols, rows};
    else void this.spawn(s, cols, rows);
  }

  shutdown(): void {
    for (const id of Array.from(this.shells.keys())) this.close(id);
  }

  private start(target: ShellTarget): string {
    const s: Running = {
      id: `${HOST_TERMINAL_PREFIX}${randomUUID()}`,
      target,
      shell: null,
      opening: false,
      size: null,
      exited: false,
      buffer: '',
      end: 0,
      unsent: '',
      timer: null,
    };

    this.shells.set(s.id, s);

    return s.id;
  }

  private async spawn(s: Running, cols: number, rows: number): Promise<void> {
    s.opening = true;
    this.output(s, '\x1b[2mConnecting to the machine…\x1b[0m\r\n');
    const nonce = newNonce();
    let shell: Shell | null = null;

    const requests = new CredentialRequests(nonce, () => {
      const token = s.target.gitToken();
      if (!token)
        this.output(
          s,
          '\r\n\x1b[33mNo GitHub token: add one in Settings → Cloud.\x1b[0m\r\n',
        );
      // An empty line still answers, so git stops waiting and reports it couldn't sign in.
      shell?.write(`${token ?? ''}\n`);
    });

    try {
      shell = await s.target.open({
        cwd: s.target.folder.path,
        cols,
        rows,
        env: {...TERMINAL_ENV, ...gitCredentialEnv(nonce)},
        onData: data => {
          const shown = requests.filter(data);
          if (shown) this.output(s, shown);
        },
        onExit: code => this.exited(s, code),
      });
    } catch (err) {
      s.opening = false;
      this.output(
        s,
        `\x1b[31mCouldn't start the shell: ${(err as Error).message}\x1b[0m\r\n`,
      );

      this.exited(s, -1);

      return;
    }

    s.opening = false;

    // Closed while it was opening.
    if (this.shells.get(s.id) !== s) {
      shell.kill();

      return;
    }

    s.shell = shell;
    // The window may have changed size while the machine woke or connected.
    if (s.size && (s.size.cols !== cols || s.size.rows !== rows))
      shell.resize(s.size.cols, s.size.rows);
    s.size = null;
  }

  private exited(s: Running, code: number): void {
    // A shell closed on purpose is already gone; only one that ended by itself is reported.
    if (this.shells.get(s.id) !== s || s.exited) return;
    s.exited = true;
    this.send(s);
    this.events.onExit(s.id, code);

    for (const {place, tabs} of this.places.values()) {
      if (!tabs.some(t => t.kind === 'terminal' && t.terminalId === s.id))
        continue;
      this.set(
        place,
        tabs.map(t =>
          t.kind === 'terminal' && t.terminalId === s.id
            ? {...t, exited: true}
            : t,
        ),
      );

      return;
    }
  }

  private output(s: Running, data: string): void {
    s.buffer += data;
    if (s.buffer.length > MAX_BUFFER + BUFFER_SLACK)
      s.buffer = s.buffer.slice(-MAX_BUFFER);
    s.end += data.length;
    s.unsent += data;
    s.timer ??= setTimeout(() => this.send(s), SEND_MS);
  }

  private send(s: Running): void {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    if (!s.unsent) return;
    const data = s.unsent;
    s.unsent = '';
    this.events.onData(s.id, data, s.end);
  }

  private close(id: string): void {
    const s = this.shells.get(id);
    if (!s) return;
    this.shells.delete(id);
    if (s.timer) clearTimeout(s.timer);
    if (!s.exited) s.shell?.kill();
  }

  private find(place: HostPlace, id: string): ToolTab {
    const tab = this.list(place).find(t => t.id === id);
    if (!tab) throw new Error('Tab not found.');

    return tab;
  }

  private set(place: HostPlace, tabs: ToolTab[]): void {
    const p = {workspaceId: place.workspaceId, worktreeId: place.worktreeId};
    if (tabs.length) this.places.set(key(p), {place: p, tabs});
    else this.places.delete(key(p));
    this.events.onTabs({...p, placement: 'cloud', tabs});
  }
}

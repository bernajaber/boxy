import {createHash} from 'node:crypto';
import {basename, join, resolve, sep} from 'node:path';

import type {ResolveConflictInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  ConflictCheckout,
  ConflictState,
} from '@n8n-werk/protocol/host-api/types';

import {type Git, LITERAL, localRepos} from './git';

/**
 * Resolving conflicts by hand: what conflicts in a place's checkouts, saving a file's resolution, and finishing or
 * aborting the merge or rebase. Checkouts are given as folders; only a file git lists as conflicted is ever written.
 * Each takes the `Git` of the machine the checkouts are on, this computer's by default.
 */

/** Larger files are left to an editor; the page would choke on them. */
const MAX_TEXT = 2 * 1024 * 1024;

/** What a client addresses a checkout by: stable for its folder, without telling the client where that is. */
export const checkoutId = (path: string) =>
  createHash('sha256').update(resolve(path)).digest('hex').slice(0, 16);

async function readText(g: Git, path: string): Promise<string | null> {
  try {
    const size = await g.host.size(path);
    if (size === undefined || size > MAX_TEXT) return null;
    const text = await g.host.readFile(path);
    // A NUL byte early on means binary, as git judges it.
    if (text.slice(0, 8000).includes('\0')) return null;
    // The mark of a file that isn't UTF-8: saving this text would damage its characters.
    if (text.includes('\uFFFD')) return null;

    return text;
  } catch {
    return null;
  }
}

async function checkoutState(
  g: Git,
  path: string,
): Promise<ConflictCheckout | null> {
  const operation = await g.integrationInProgress(path);
  const files = await g.conflictedFiles(path, operation);
  if (!operation && files.length === 0) return null;
  const root = (await g.repoRoot(path)) ?? path;

  return {
    id: checkoutId(path),
    name: basename(root),
    operation,
    files: await Promise.all(
      files.map(async f => ({
        ...f,
        text: await readText(g, join(path, f.path)),
      })),
    ),
  };
}

export async function conflictState(
  checkouts: string[],
  g: Git = localRepos,
): Promise<ConflictState> {
  const found = await Promise.all(checkouts.map(c => checkoutState(g, c)));

  return {checkouts: found.filter((c): c is ConflictCheckout => c !== null)};
}

/** Saves one file's resolution and stages it. The file must be one git lists as conflicted in one of `checkouts`. */
export async function resolveConflict(
  checkouts: string[],
  input: ResolveConflictInput,
  g: Git = localRepos,
): Promise<void> {
  const checkout = checkouts.find(c => checkoutId(c) === input.checkout);
  if (!checkout) throw new Error("That folder isn't part of this checkout.");
  const operation = await g.integrationInProgress(checkout);
  const file = (await g.conflictedFiles(checkout, operation)).find(
    f => f.path === input.path,
  );

  if (!file) throw new Error(`${input.path} no longer has conflicts.`);
  const full = resolve(checkout, file.path);
  if (!full.startsWith(`${resolve(checkout)}${sep}`))
    throw new Error('That file is outside the checkout.');

  if (input.resolution.kind === 'text') {
    await g.host.writeFile(full, input.resolution.text);
    await g.git(checkout, [LITERAL, 'add', '--', file.path]);

    return;
  }

  await g.resolveToSide(checkout, file.path, input.resolution.kind, operation);
}

/** Finishes the merge or rebase in each checkout that has nothing left to resolve. */
export async function finishConflicts(
  checkouts: string[],
  g: Git = localRepos,
): Promise<void> {
  const state = await conflictState(checkouts, g);
  const waiting = state.checkouts.filter(c => c.files.length > 0);

  if (waiting.length) {
    const left = waiting.reduce((n, c) => n + c.files.length, 0);
    throw new Error(
      `${left} ${left === 1 ? 'file still has' : 'files still have'} conflicts to resolve first.`,
    );
  }

  for (const c of state.checkouts) {
    const path = checkouts.find(p => checkoutId(p) === c.id);
    if (path && c.operation) await g.continueIntegration(path, c.operation);
  }
}

/** Aborts the merge or rebase in each checkout, which puts it back as it was before. */
export async function abortConflicts(
  checkouts: string[],
  g: Git = localRepos,
): Promise<void> {
  for (const path of checkouts) {
    const operation = await g.integrationInProgress(path);
    if (operation) await g.abortIntegration(path, operation);
  }
}

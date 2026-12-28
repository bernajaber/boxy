import {LocalSandbox} from './local-sandbox.ts';
import type {
  IsolationMode,
  LocalSandboxOptions,
  Mount,
  Sandbox,
} from './types.ts';

/** What a host asks for when a thread needs somewhere to run: its folders, network and optional isolation override. */
export interface SandboxRequest {
  mounts: readonly Mount[];
  allowNetwork: LocalSandboxOptions['allowNetwork'];
  isolation?: IsolationMode;
  readOnly?: readonly string[];
  toolOutputFiles?: Set<string>;
  privatePaths?: readonly string[];
}

/**
 * A host chooses its sandbox factory; cloud hosts can supply a separate machine.
 */
export type SandboxFactory = (req: SandboxRequest) => Sandbox;

/** Sandboxes on this machine. `auto` selects Seatbelt on macOS and unisolated on Linux; `bubblewrap` requires Bubblewrap on Linux; `none` runs commands unisolated. */
export function localSandboxes(
  defaultIsolation: IsolationMode = 'auto',
): SandboxFactory {
  return ({
    mounts,
    allowNetwork,
    isolation,
    readOnly,
    toolOutputFiles,
    privatePaths,
  }) =>
    new LocalSandbox({
      mounts: mounts.map(m => ({name: m.name, path: m.path})),
      allowNetwork,
      isolation:
        defaultIsolation === 'none' || isolation === 'none'
          ? 'none'
          : !isolation || isolation === 'auto'
            ? defaultIsolation
            : isolation,
      readOnly,
      toolOutputFiles,
      privatePaths,
    });
}

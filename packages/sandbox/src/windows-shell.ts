import {randomUUID} from 'node:crypto';
import {unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

export interface PreparedWindowsShell {
  command: string;
  args: string[];
  cleanup: () => void;
}

/**
 * Prepares a Windows `cmd.exe` invocation.
 * Single-line commands run directly via `/d /s /c "<command>"`.
 * Multi-line commands are written to a temporary `.cmd` script because `cmd.exe /c`
 * silently truncates everything after the first newline.
 */
export function prepareWindowsShellCommand(
  script: string,
  comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
): PreparedWindowsShell {
  if (!/[\r\n]/.test(script)) {
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${script}"`],
      cleanup: () => {},
    };
  }

  const file = path.join(tmpdir(), `werk-cmd-${randomUUID()}.cmd`);
  const normalized = script
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n/g, '\r\n');

  writeFileSync(file, `@echo off\r\n${normalized}\r\n`, 'utf8');

  return {
    command: comspec,
    args: ['/d', '/c', `"${file}"`],
    cleanup: () => {
      try {
        unlinkSync(file);
      } catch {
        // Best-effort cleanup of temporary batch file.
      }
    },
  };
}

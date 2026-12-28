import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';

import {writeFileAtomic} from '@n8n-werk/core';

import {loopHome} from './config.ts';

/**
 * Which repository config files the user has allowed to start servers, and in what exact state.
 * Trust belongs to both the file path and its content hash: changing either requires approval again.
 */
export interface TrustStore {
  isTrusted(file: string, hash: string): boolean;
  trust(file: string, hash: string): void;
}

/** Trust kept in a private JSON file under the Boxy home directory. */
export class FileTrustStore implements TrustStore {
  constructor(
    private readonly file = path.join(loopHome(), 'trusted-mcp.json'),
  ) {}

  isTrusted(file: string, hash: string): boolean {
    return this.read()[file] === hash;
  }

  trust(file: string, hash: string): void {
    const data = this.read();
    data[file] = hash;
    mkdirSync(path.dirname(this.file), {recursive: true});
    writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  }

  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {};

    try {
      const data: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};

      return Object.fromEntries(
        Object.entries(data).flatMap(([file, hash]) =>
          typeof hash === 'string' ? [[file, hash]] : [],
        ),
      );
    } catch {
      return {};
    }
  }
}

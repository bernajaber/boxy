import {createHash, randomBytes, randomInt, timingSafeEqual} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

/** A paired device as the admin sees it; its token is never stored or shown again. */
export interface Device {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number | null;
}

interface StoredDevice extends Device {
  /** SHA-256 of the device's token. */
  tokenHash: string;
}

interface PairingCode {
  code: string;
  expiresAt: number;
}

/** How long a pairing code works. */
const PAIRING_MS = 10 * 60 * 1000;
const PAIRING_FAILURE_LIMIT = 5;
const PAIRING_LOCK_MS = 10 * 60 * 1000;

const hash = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/** Constant-time comparison of two hex digests. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');

  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Who may use the server. Devices pair once with a short code shown on the server, and get a token of their own that
 * can be revoked without affecting the others. Saved in `devices.json` in the data folder; tokens only as hashes.
 */
export class DeviceStore {
  private devices: StoredDevice[];
  private codes: PairingCode[] = [];
  private pairingFailures = 0;
  private pairingLockedUntil = 0;
  private readonly file: string;

  constructor(
    dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = join(dataDir, 'devices.json');
    this.devices = this.load();
  }

  list(): Device[] {
    return this.devices.map(({tokenHash: _, ...d}) => d);
  }

  /** A new six-digit code that pairs one device within `PAIRING_MS`. */
  newPairingCode(): PairingCode {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const pairing = {code, expiresAt: this.now() + PAIRING_MS};
    this.codes = [...this.live(), pairing];

    return pairing;
  }

  /** Spends a pairing code on a device, returning its token; undefined when the code is wrong, expired, or pairing is temporarily locked. */
  pair(
    code: string,
    name: string,
  ): {device: Device; token: string} | undefined {
    if (this.pairingLockedUntil > this.now()) return undefined;

    if (this.pairingLockedUntil) {
      this.pairingLockedUntil = 0;
      this.pairingFailures = 0;
    }

    const match = this.live().find(c => c.code === code.trim());

    if (!match) {
      if (++this.pairingFailures >= PAIRING_FAILURE_LIMIT)
        this.pairingLockedUntil = this.now() + PAIRING_LOCK_MS;

      return undefined;
    }

    this.pairingFailures = 0;
    this.codes = this.codes.filter(c => c !== match);

    const token = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      id: randomBytes(8).toString('hex'),
      name: name.trim().slice(0, 80) || 'Device',
      pairedAt: this.now(),
      lastSeenAt: null,
      tokenHash: hash(token),
    };

    this.devices.push(device);
    this.save();
    const {tokenHash: _, ...shown} = device;

    return {device: shown, token};
  }

  /** The device a token belongs to, noting it was seen; undefined for unknown or revoked tokens. */
  authenticate(token: string | undefined): Device | undefined {
    if (!token) return undefined;
    const digest = hash(token);
    const device = this.devices.find(d => sameHash(d.tokenHash, digest));
    if (!device) return undefined;

    // Saved at most once a minute: every call authenticates.
    if (!device.lastSeenAt || this.now() - device.lastSeenAt > 60_000) {
      device.lastSeenAt = this.now();
      this.save();
    }

    const {tokenHash: _, ...shown} = device;

    return shown;
  }

  /** Whether a device with this id was paired and is now revoked. */
  revoke(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter(d => d.id !== id);
    if (this.devices.length === before) return false;
    this.save();

    return true;
  }

  private live(): PairingCode[] {
    return this.codes.filter(c => c.expiresAt > this.now());
  }

  private load(): StoredDevice[] {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as {
        devices?: StoredDevice[];
      };

      return Array.isArray(data.devices) ? data.devices : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), {recursive: true});
    const tmp = `${this.file}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({version: 1, devices: this.devices}, null, 2),
      {mode: 0o600},
    );

    renameSync(tmp, this.file);
  }
}

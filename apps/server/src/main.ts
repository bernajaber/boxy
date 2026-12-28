import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {hostTelemetry} from '@n8n-werk/host';

import {readConfig} from './env';
import {createCloudServer} from './server';

function resolveAppVersion(): string | undefined {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;

  try {
    const desktopPkg = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../desktop/package.json',
    );

    const parsed = JSON.parse(readFileSync(desktopPkg, 'utf8')) as {
      version?: string;
    };

    if (parsed.version) return parsed.version;
  } catch {
    // Ignore when desktop package.json isn't present in a standalone deployment.
  }

  return process.env.K_REVISION;
}

const telemetry = hostTelemetry({
  runtime: 'cloud-server',
  isProduction:
    process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE),
  appVersion: resolveAppVersion(),
});

const config = readConfig();
const server = await createCloudServer(config, {telemetry});

server.http.listen(config.port, config.host, () => {
  console.log(`Boxy cloud host on http://${config.host}:${config.port}`);
  console.log(`Data in ${config.dataDir}`);
  if (config.foldersRoot)
    console.log(`Workspace folders in ${config.foldersRoot}`);

  if (server.accounts) {
    console.log(
      server.accounts.signIn.provider === 'google'
        ? `Sign in with Google at ${config.publicUrl}`
        : `Sign in at ${config.publicUrl} with any email (local test sign-in; set GOOGLE_CLIENT_ID for Google)`,
    );

    return;
  }

  // Pairing needs a code from somewhere a device can't reach on its own: the server's log.
  const {code, expiresAt} = server.devices!.newPairingCode();
  const minutes = Math.round((expiresAt - Date.now()) / 60_000);
  const paired = server.devices!.list().length;
  console.log(
    `Pairing code: ${code} (works once, for ${minutes} minutes; ${paired} device${paired === 1 ? '' : 's'} paired)`,
  );
});

let closing = false;

const shutdown = () => {
  if (closing) return;
  closing = true;
  void server
    .close()
    .finally(() => telemetry.shutdown().catch(() => {}))
    .finally(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Keep one account's background error (e.g. a bot routine) from crashing the whole cloud server.
process.on('unhandledRejection', err => {
  console.error('Unhandled rejection:', err);
  telemetry.captureError(err, {error_source: 'unhandled', handled: false});
});

process.on('uncaughtException', err => {
  console.error('Uncaught exception:', err);
  telemetry.captureError(err, {error_source: 'unhandled', handled: false});
});

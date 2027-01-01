// Signs Windows files as n8n GmbH with Azure Artifact Signing. electron-builder calls the default export for every
// file it packages (electron-builder.signed.yml). The release job's GitHub identity replaces a stored secret.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, openSync, readSync} from 'node:fs';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const run = promisify(execFile);
const ATTEMPTS = 3;

const client = {
  version: '1.0.146',
  sha256: '7761e5d8f31e54b764da21d33cd8b0a2940e1b05526c7dfcb5e94b0431426f70',
};

const account = {
  Endpoint: 'https://weu.codesigning.azure.net/',
  CodeSigningAccountName: 'n8n-signing',
  CertificateProfileName: 'n8n-windows',
  ExcludeCredentials: [
    'ManagedIdentityCredential',
    'SharedTokenCacheCredential',
    'VisualStudioCredential',
    'VisualStudioCodeCredential',
    'AzureCliCredential',
    'AzurePowerShellCredential',
    'AzureDeveloperCliCredential',
    'InteractiveBrowserCredential',
  ],
};

// The `werk-release-signing` app registration. These IDs are not secret.
const identity = {
  AZURE_TENANT_ID: 'f74a16de-d751-4c66-8e3a-3e698912c508',
  AZURE_CLIENT_ID: '6b7c752d-2019-408e-ab35-39b2e0fa7515',
};

/** Whether a file is Windows code, and if so whether it carries a signature. Does not check that the signature is valid. */
export function signatureState(path) {
  const file = openSync(path, 'r');

  const read = (position, length) => {
    const bytes = Buffer.alloc(length);

    return readSync(file, bytes, 0, length, position) === length ? bytes : null;
  };

  try {
    if (read(0, 2)?.toString('latin1') !== 'MZ') return 'not-code';
    const header = read(0x3c, 4)?.readUInt32LE();
    if (
      header === undefined ||
      read(header, 4)?.toString('latin1') !== 'PE\0\0'
    )
      return 'not-code';
    const optional = header + 24;
    const wide = read(optional, 2)?.readUInt16LE() === 0x20b;
    // The certificate table is the fifth data directory: a file offset, then a size.
    const size = read(optional + (wide ? 112 : 96) + 4 * 8 + 4, 4);

    return size?.readUInt32LE() ? 'signed' : 'unsigned';
  } finally {
    closeSync(file);
  }
}

async function installTools() {
  const response = await fetch(
    `https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/${client.version}/microsoft.artifactsigning.client.${client.version}.nupkg`,
  );

  if (!response.ok)
    throw new Error(`Signing client download failed (${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== client.sha256)
    throw new Error('The signing client does not match its pinned hash.');

  const dir = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'sign-'));
  const archive = join(dir, 'client.nupkg');
  await writeFile(archive, bytes);
  await run(join(process.env.SystemRoot, 'System32/tar.exe'), [
    '-xf',
    archive,
    '-C',
    dir,
  ]);

  const kits = join(process.env['ProgramFiles(x86)'], 'Windows Kits/10/bin');
  const kit = (await readdir(kits))
    .filter(name => /^10\.0\.\d+\.\d+$/.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', {numeric: true}))
    .at(-1);

  if (!kit) throw new Error('Signing needs signtool from the Windows SDK.');

  return {
    signtool: join(kits, kit, 'x64/signtool.exe'),
    dlib: join(dir, 'bin/x64/Azure.CodeSigning.Dlib.dll'),
  };
}

let tools;

function signingTools() {
  tools ??= installTools().catch(error => {
    tools = undefined;
    throw error;
  });

  return tools;
}

async function githubToken() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token)
    throw new Error('Signing only works in the release job (id-token: write).');
  const response = await fetch(
    `${url}&audience=${encodeURIComponent('api://AzureADTokenExchange')}`,
    {headers: {authorization: `Bearer ${token}`}},
  );

  if (!response.ok)
    throw new Error(`GitHub refused a signing token (${response.status}).`);

  return (await response.json()).value;
}

async function signFile(path) {
  // GitHub's tokens last minutes, less than a build, so every file gets a fresh one.
  const token = await githubToken();
  const {signtool, dlib} = await signingTools();
  const work = await mkdtemp(
    join(process.env.RUNNER_TEMP || tmpdir(), 'sign-'),
  );

  try {
    const metadata = join(work, 'metadata.json');
    const tokenFile = join(work, 'token');
    await writeFile(metadata, JSON.stringify(account));
    await writeFile(tokenFile, token, {mode: 0o600});
    await run(
      signtool,
      [
        'sign',
        '/fd',
        'SHA256',
        '/tr',
        'http://timestamp.acs.microsoft.com',
        '/td',
        'SHA256',
        '/dlib',
        dlib,
        '/dmdf',
        metadata,
        path,
      ],
      {
        env: {
          ...process.env,
          ...identity,
          AZURE_FEDERATED_TOKEN_FILE: tokenFile,
        },
        timeout: 300_000,
        windowsHide: true,
      },
    ).catch(error => {
      // signtool explains failures on stdout, which execFile leaves out of the message.
      throw new Error(`${error.message}\n${error.stdout ?? ''}`.trim());
    });
  } finally {
    await rm(work, {recursive: true, force: true});
  }
}

export default async function sign({path}) {
  // Postgres and Microsoft files keep their own publishers' signatures.
  if (signatureState(path) !== 'unsigned') return;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await signFile(path);
      console.log(`  • signed ${path}`);

      return;
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
      console.warn(`  • signing ${path} failed, retrying: ${error.message}`);
      await delay(attempt * 5_000);
    }
  }
}

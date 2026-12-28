// Releases a new version of the Boxy cloud server + web client to GCP.
//
// Targets (`--target=<cloud-run|gke>` or `N8N_LOOP_CLOUD_TARGET`, default: `cloud-run`):
//
//   cloud-run (dedicated loop-515720 project, infra/gcp/ in this repo):
//     1. Builds a linux/amd64 container image from apps/server/Dockerfile and pushes to loop-515720 Artifact Registry.
//     2. Deploys the immutable @sha256:... digest to Cloud Run service `n8n-loop` in europe-west1.
//     3. Verifies https://n8n-loop-804240560056.europe-west1.run.app/api/health returns 200 {"ok":true}.
//
//   gke (legacy n8n-model-training deployment):
//     1. Builds a linux/amd64 container image from apps/server/Dockerfile and pushes to Artifact Registry.
//     2. Patches the GKE Deployment (n8n-loop/n8n-loop-server) to the immutable @sha256:... digest and waits for rollout.
//     3. Verifies https://loop-34-49-224-49.sslip.io/healthz returns 200 {"ok":true}.
//     4. Opens a one-line sync PR in n8n-io/model-training updating n8n_loop_image_tag (pass --no-infra-pr to skip).
//
// Cloud Run deployments come from the protected Release workflow. GKE stays operator-driven.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {buildCloudRunImage, deployCloudRun} from './release-cloud-run.mjs';
import {resolveVersion} from './release-version.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const positional = [];
let dryRun = false;
let buildOnly = false;
let skipInfraPr = false;
let targetArg = null;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];

  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--build-only') {
    buildOnly = true;
  } else if (arg === '--no-infra-pr') {
    skipInfraPr = true;
  } else if (arg === '--target' || arg.startsWith('--target=')) {
    const value =
      arg === '--target' ? args[++i] : arg.slice('--target='.length);

    if (
      targetArg !== null ||
      !['gke', 'cloud-run'].includes(value?.toLowerCase())
    ) {
      console.error('Pass --target once with a value of gke or cloud-run.');
      process.exit(1);
    }

    targetArg = value;
  } else if (arg.startsWith('-')) {
    console.error(`Unknown option: ${arg}`);
    process.exit(1);
  } else {
    if (!arg || positional.length) {
      console.error('Expected at most one non-empty bump or version.');
      process.exit(1);
    }

    positional.push(arg);
  }
}

const TARGET = (
  targetArg ||
  process.env.N8N_WERK_CLOUD_TARGET ||
  process.env.N8N_LOOP_CLOUD_TARGET ||
  'cloud-run'
).toLowerCase();

if (TARGET !== 'gke' && TARGET !== 'cloud-run') {
  console.error(`Invalid --target "${TARGET}". Expected "gke" or "cloud-run".`);
  process.exit(1);
}

const isCloudRun = TARGET === 'cloud-run';

const GCP_PROJECT =
  process.env.N8N_WERK_GCP_PROJECT ||
  process.env.N8N_LOOP_GCP_PROJECT ||
  (isCloudRun ? 'loop-515720' : 'n8n-model-training');

const GCP_REGION =
  process.env.N8N_WERK_GCP_REGION ||
  process.env.N8N_LOOP_GCP_REGION ||
  'europe-west1';

const AR_REPO =
  process.env.N8N_WERK_AR_REPO || process.env.N8N_LOOP_AR_REPO || 'n8n-loop';

const IMAGE_NAME = `${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT}/${AR_REPO}/server`;

const CLOUD_RUN_SERVICE =
  process.env.N8N_WERK_CLOUD_RUN_SERVICE ||
  process.env.N8N_LOOP_CLOUD_RUN_SERVICE ||
  'n8n-loop';

const GKE_CLUSTER =
  process.env.N8N_WERK_GKE_CLUSTER ||
  process.env.N8N_LOOP_GKE_CLUSTER ||
  'research-cluster';

const GKE_ZONE =
  process.env.N8N_WERK_GKE_ZONE ||
  process.env.N8N_LOOP_GKE_ZONE ||
  'europe-north1-a';

const K8S_NAMESPACE =
  process.env.N8N_WERK_K8S_NAMESPACE ||
  process.env.N8N_LOOP_K8S_NAMESPACE ||
  'n8n-loop';

const K8S_DEPLOYMENT =
  process.env.N8N_WERK_K8S_DEPLOYMENT ||
  process.env.N8N_LOOP_K8S_DEPLOYMENT ||
  'n8n-loop-server';

const K8S_CONTAINER =
  process.env.N8N_WERK_K8S_CONTAINER ||
  process.env.N8N_LOOP_K8S_CONTAINER ||
  'server';

const DEFAULT_HEALTH_URL = isCloudRun
  ? 'https://n8n-loop-804240560056.europe-west1.run.app/api/health'
  : 'https://loop-34-49-224-49.sslip.io/healthz';

const HEALTH_URL =
  process.env.N8N_WERK_HEALTH_URL ||
  process.env.N8N_LOOP_HEALTH_URL ||
  DEFAULT_HEALTH_URL;

const INFRA_REPO =
  process.env.N8N_WERK_INFRA_REPO ||
  process.env.N8N_LOOP_INFRA_REPO ||
  'n8n-io/model-training';

const INFRA_TFVARS = 'infra/gcp/deployment.auto.tfvars';

const ROLLOUT_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 3_000;

const run = (cmd, cmdArgs, opts = {}) => {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);

  return execFileSync(cmd, cmdArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    ...opts,
  });
};

const capture = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();

const works = (cmd, cmdArgs) => {
  try {
    execFileSync(cmd, cmdArgs, {stdio: 'ignore'});

    return true;
  } catch {
    return false;
  }
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const k8sRequest = async (endpoint, token, path, init = {}) => {
  const res = await fetch(`https://${endpoint}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...init.headers,
    },
  });

  const text = await res.text();

  if (!res.ok) {
    throw new Error(
      `Kubernetes API ${init.method ?? 'GET'} ${path} -> ${res.status}: ${text}`,
    );
  }

  return text ? JSON.parse(text) : null;
};

const waitForRollout = async (endpoint, token, targetImage) => {
  const path = `/apis/apps/v1/namespaces/${K8S_NAMESPACE}/deployments/${K8S_DEPLOYMENT}`;
  const deadline = Date.now() + ROLLOUT_TIMEOUT_MS;

  console.log(`\nWaiting for ${K8S_NAMESPACE}/${K8S_DEPLOYMENT} rollout…`);

  while (Date.now() < deadline) {
    const dep = await k8sRequest(endpoint, token, path);
    const desired = dep.spec?.replicas ?? 1;
    const gen = dep.metadata?.generation ?? 0;
    const status = dep.status ?? {};
    const currentImage = dep.spec?.template?.spec?.containers?.find(
      c => c.name === K8S_CONTAINER,
    )?.image;

    const ready =
      currentImage === targetImage &&
      (status.observedGeneration ?? 0) >= gen &&
      (status.updatedReplicas ?? 0) >= desired &&
      (status.readyReplicas ?? 0) >= desired &&
      (status.availableReplicas ?? 0) >= desired &&
      (status.unavailableReplicas ?? 0) === 0;

    if (ready) {
      console.log(`Deployment ready (${status.readyReplicas}/${desired}).`);

      return;
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(
    `Timed out waiting for ${K8S_NAMESPACE}/${K8S_DEPLOYMENT} rollout after ${ROLLOUT_TIMEOUT_MS / 1000}s.`,
  );
};

const waitForHealthz = async url => {
  const deadline = Date.now() + 90_000;
  let lastError = 'no response';

  console.log(`\nChecking ${url}…`);

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });

      if (res.ok) {
        const body = await res.json().catch(() => null);

        if (body?.ok === true) {
          console.log(`Health check passed: ${JSON.stringify(body)}`);

          return;
        }

        lastError = `unexpected body: ${JSON.stringify(body)}`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`Health check failed at ${url}: ${lastError}`);
};

const openInfraSyncPr = (version, digest) => {
  const digestRef = `@${digest}`;
  const fileMeta = JSON.parse(
    capture('gh', ['api', `repos/${INFRA_REPO}/contents/${INFRA_TFVARS}`]),
  );

  const currentContent = Buffer.from(fileMeta.content, 'base64').toString(
    'utf8',
  );

  const pattern = /^(n8n_loop_image_tag\s*=\s*)"([^"]+)"/m;
  const match = currentContent.match(pattern);

  if (!match) {
    throw new Error(
      `Could not find n8n_loop_image_tag in ${INFRA_REPO}:${INFRA_TFVARS}`,
    );
  }

  if (match[2] === digestRef) {
    console.log(
      `\n${INFRA_REPO}:${INFRA_TFVARS} already pins ${digestRef}; skipping sync PR.`,
    );

    return null;
  }

  const updatedContent = currentContent.replace(pattern, `$1"${digestRef}"`);
  const baseSha = capture('gh', [
    'api',
    `repos/${INFRA_REPO}/git/ref/heads/main`,
    '--jq',
    '.object.sha',
  ]);

  const branch = `chore/n8n-loop-server-${version}-${digest.slice(7, 15)}`;

  capture('gh', [
    'api',
    `repos/${INFRA_REPO}/git/refs`,
    '-X',
    'POST',
    '-f',
    `ref=refs/heads/${branch}`,
    '-f',
    `sha=${baseSha}`,
  ]);

  capture('gh', [
    'api',
    `repos/${INFRA_REPO}/contents/${INFRA_TFVARS}`,
    '-X',
    'PUT',
    '-f',
    `message=Bump n8n-loop server image to v${version}`,
    '-f',
    `content=${Buffer.from(updatedContent, 'utf8').toString('base64')}`,
    '-f',
    `sha=${fileMeta.sha}`,
    '-f',
    `branch=${branch}`,
  ]);

  const prUrl = capture('gh', [
    'pr',
    'create',
    '--repo',
    INFRA_REPO,
    '--base',
    'main',
    '--head',
    branch,
    '--title',
    `chore(n8n-loop): bump server image to v${version}`,
    '--body',
    [
      `Pins \`n8n_loop_image_tag\` to the image deployed live by \`pnpm release\` for Boxy \`v${version}\`:`,
      '',
      `- Image: \`${IMAGE_NAME}:${version}\``,
      `- Digest: \`${digestRef}\``,
      `- Health check: \`${HEALTH_URL}\` returned \`200 {"ok":true}\``,
    ].join('\n'),
  ]);

  return prUrl;
};

const {version: current} = JSON.parse(
  readFileSync(join(repoRoot, 'apps/desktop/package.json'), 'utf8'),
);

const version = resolveVersion(current, positional[0] ?? current);
const source = process.env.WERK_CLOUD_SOURCE;
const prebuiltDigest = process.env.WERK_CLOUD_DIGEST || undefined;

if (buildOnly && (!isCloudRun || skipInfraPr || positional.length)) {
  console.error('--build-only is only supported for --target=cloud-run.');
  process.exit(1);
}

if (isCloudRun && !dryRun && (!source || positional.length)) {
  throw new Error(
    'Dispatch the protected Cloud Run job with pnpm release:cloud.',
  );
}

// Preflight checks.
const needsDocker = !isCloudRun || buildOnly || !prebuiltDigest;

if (needsDocker && !works('docker', ['buildx', 'version'])) {
  console.error('Docker buildx is not available. Start Docker Desktop first.');
  process.exit(1);
}

if (!works('gcloud', ['auth', 'print-access-token'])) {
  console.error('gcloud is not signed in. Run: gcloud auth login');
  process.exit(1);
}

if (!isCloudRun && !skipInfraPr && !works('gh', ['auth', 'status'])) {
  console.error('The GitHub CLI is not signed in. Run: gh auth login');
  process.exit(1);
}

const versionTag = `${IMAGE_NAME}:${(isCloudRun && source) || version}`;
const latestTag = `${IMAGE_NAME}:latest`;

let gkeEndpoint = null;

if (isCloudRun) {
  console.log(
    `Cloud release ${source ?? version} (target: cloud-run)\n` +
      `  Project:  ${GCP_PROJECT}\n` +
      `  Region:   ${GCP_REGION}\n` +
      `  Service:  ${CLOUD_RUN_SERVICE}\n` +
      `  Image:    ${versionTag}\n` +
      `  Health:   ${HEALTH_URL}`,
  );
} else {
  gkeEndpoint = capture('gcloud', [
    'container',
    'clusters',
    'describe',
    GKE_CLUSTER,
    `--project=${GCP_PROJECT}`,
    `--zone=${GKE_ZONE}`,
    '--format=value(controlPlaneEndpointsConfig.dnsEndpointConfig.endpoint)',
  ]);

  if (!gkeEndpoint) {
    console.error(
      `Could not resolve DNS endpoint for GKE cluster ${GKE_CLUSTER} in ${GCP_PROJECT}/${GKE_ZONE}.`,
    );

    process.exit(1);
  }

  console.log(
    `Cloud release v${version} (target: gke)\n` +
      `  Project:  ${GCP_PROJECT}\n` +
      `  Image:    ${versionTag}\n` +
      `  Cluster:  ${GKE_CLUSTER} (${gkeEndpoint})\n` +
      `  Target:   ${K8S_NAMESPACE}/${K8S_DEPLOYMENT}\n` +
      `  Health:   ${HEALTH_URL}\n` +
      `  Infra PR: ${skipInfraPr ? 'skipped (--no-infra-pr)' : `${INFRA_REPO}:${INFRA_TFVARS}`}`,
  );
}

if (dryRun) {
  console.log('\nDry run: preflight checks passed.');
  process.exit(0);
}

if (isCloudRun && buildOnly) {
  const {digest, reused} = buildCloudRunImage({
    project: GCP_PROJECT,
    region: GCP_REGION,
    image: IMAGE_NAME,
    source,
    run,
    capture,
    output: process.env.GITHUB_OUTPUT,
    reuseExisting: true,
  });

  console.log(
    `\n${reused ? 'Reused' : 'Built and pushed'} ${IMAGE_NAME}@${digest}`,
  );

  process.exit(0);
}

if (isCloudRun) {
  await deployCloudRun({
    project: GCP_PROJECT,
    region: GCP_REGION,
    service: CLOUD_RUN_SERVICE,
    image: IMAGE_NAME,
    source,
    health: HEALTH_URL,
    run,
    capture,
    waitForHealth: waitForHealthz,
    summary: process.env.GITHUB_STEP_SUMMARY,
    output: process.env.GITHUB_OUTPUT,
    prebuiltDigest,
  });

  process.exit(0);
}

// Legacy GKE release.

run('gcloud', [
  'auth',
  'configure-docker',
  `${GCP_REGION}-docker.pkg.dev`,
  '--quiet',
]);

run('docker', [
  'buildx',
  'build',
  '--platform',
  'linux/amd64',
  '-f',
  'apps/server/Dockerfile',
  '-t',
  versionTag,
  '-t',
  latestTag,
  '--push',
  '.',
]);

// 2. Resolve immutable @sha256:... digest from Artifact Registry.
const digest = capture('gcloud', [
  'artifacts',
  'docker',
  'images',
  'describe',
  versionTag,
  `--project=${GCP_PROJECT}`,
  '--format=value(image_summary.digest)',
]);

if (!digest.startsWith('sha256:')) {
  console.error(
    `Failed to resolve image digest for ${versionTag} (got "${digest}").`,
  );

  process.exit(1);
}

const pinnedImage = `${IMAGE_NAME}@${digest}`;
console.log(`\nPushed ${pinnedImage}`);

// 3. Roll out to target runtime and verify /healthz.
let prUrl = null;
const token = capture('gcloud', ['auth', 'print-access-token']);
const depPath = `/apis/apps/v1/namespaces/${K8S_NAMESPACE}/deployments/${K8S_DEPLOYMENT}`;

await k8sRequest(gkeEndpoint, token, depPath, {
  method: 'PATCH',
  headers: {'Content-Type': 'application/strategic-merge-patch+json'},
  body: JSON.stringify({
    spec: {
      template: {
        metadata: {
          annotations: {
            'n8n-loop.io/released-version': version,
            'n8n-loop.io/released-at': new Date().toISOString(),
          },
        },
        spec: {
          containers: [{name: K8S_CONTAINER, image: pinnedImage}],
        },
      },
    },
  }),
});

await waitForRollout(gkeEndpoint, token, pinnedImage);
await waitForHealthz(HEALTH_URL);

// 4. Open a one-line sync PR in n8n-io/model-training so Terraform stays in sync.
if (!skipInfraPr) {
  try {
    prUrl = openInfraSyncPr(version, digest);
  } catch (err) {
    console.error(
      `\nWarning: cloud deploy succeeded, but opening the ${INFRA_REPO} sync PR failed:\n` +
        `  ${err instanceof Error ? err.message : String(err)}\n` +
        `Update ${INFRA_TFVARS} manually to: n8n_loop_image_tag = "@${digest}"`,
    );
  }
}

console.log(
  `\nReleased cloud server v${version} (${TARGET})\n` +
    `  Image:  ${pinnedImage}\n` +
    `  Health: ${HEALTH_URL}` +
    (prUrl ? `\n  Sync PR: ${prUrl}` : ''),
);

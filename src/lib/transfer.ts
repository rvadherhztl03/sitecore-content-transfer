import { buildPackage, type ChunkData, type PackageItem, type PackagePart } from '@/lib/package';
import { inParallel } from '@/lib/parallel';
import type { ItemCheck } from '@/lib/preflight';
import { SdkError, call, fetchItemId, graphql, type Env, type SdkClient } from '@/lib/sdk';

// The API only knows SingleItem and ItemAndDescendants; ItemAndChildren is expanded before the job is created.
export type Scope = 'SingleItem' | 'ItemAndChildren' | 'ItemAndDescendants';
// The Content Transfer API's strategies. The SDK also types LatestWin, but the API doesn't list it.
export type MergeStrategy = 'OverrideExistingItem' | 'KeepExistingItem' | 'OverrideExistingTree';
export type DataTree = { itemPath: string; scope: Scope; mergeStrategy: MergeStrategy };
export type LogType = 'info' | 'success' | 'warning' | 'error';
export type StepStatus = 'pending' | 'running' | 'done' | 'fail';

export interface RunCallbacks {
  onLog(message: string, type: LogType): void;
  onProgress(percent: number): void;
  onStepChange(index: number, status: StepStatus): void;
  /**
   * Called when the source package is ready, and again with `processed` and `skipped` once its chunks are read, when
   * Sitecore skipped some items while packaging.
   */
  onInfo?(info: { chunkCount: number; itemCount: number } & Partial<Tally>): void;
  /** Called once per target a transfer backs up first, with its backup package, when it had something to back up. */
  onBackup?(zip: Blob, target: Env): void;
}

/** One target of a transfer, and what to back up there first (see backupTreesFor; empty or left out for no backup). */
export type TransferTarget = { env: Env; backup?: DataTree[] };

/** Every import writes into this database; there is no choice. */
export const DATABASE = 'master';

export const TRANSFER_STEPS = ['Create job', 'Wait for package', 'Copy chunks', 'Assemble on target', 'Import into database', 'Verify'];
export const IMPORT_STEPS = ['Upload package', 'Assemble on target', 'Import into database', 'Verify'];
// Index of 'Import into database' in each step list; from here on a failure or cancel may leave the target importing.
export const IMPORT_STEP = { transfer: 4, import: 2 } as const;
// verifyTimeoutMs is the wait for one package file, plus msPerItem for each item in it. retryMs: the waits before
// each retry of a brief failure (so 3 attempts). edgeTimeoutMs: how long to look for published items on Experience Edge.
// uploadedWaitMs: how long to wait for an assembled file to show as Uploaded before importing it anyway.
export const TIMING = {
  pollMs: 1000,
  statusTimeoutMs: 1_800_000,
  verifyTimeoutMs: 1_800_000,
  msPerItem: 500,
  publishTimeoutMs: 1_800_000,
  retryMs: [2000, 5000],
  edgeTimeoutMs: 120_000,
  uploadedWaitMs: 60_000,
};
// Once a file is Consumed its items can be read and edited on the target, which is where the import step ends. The target
// then writes them to its database in the background: a queue of about 45 s, then about 0.2 s an item.
// ponytail: tern's measurement on SitecoreAI (github.com/markgibbons25/tern, docs/content.md); it varies with item size
// and load, and only the estimate shown uses it.
const WRITE_QUEUE_S = 45;
const WRITE_S_PER_ITEM = 0.2;
/** About how many minutes the target takes to write `items` items to its database after the import. */
export const writeMinutes = (items: number) => (items ? Math.round((WRITE_QUEUE_S + items * WRITE_S_PER_ITEM) / 60) : 0);
/** What the log and the result say once `items` items are in the `targets` named, when writing them takes a while; else null. */
export const backgroundNote = (items: number, targets: string[]) => {
  const minutes = writeMinutes(items);
  if (minutes < 2 || !targets.length) return null;
  const where = targets.length > 1 ? `${targets.slice(0, -1).join(', ')} and ${targets.at(-1)}` : targets[0];
  const each = targets.length > 1 ? ' on each' : '';
  const it = targets.length > 1 ? 'them' : 'it';
  return `The ${num(items)} items are in ${where} and can be used now. Sitecore keeps writing them to the database in the background for about ${minutes} minutes${each}; until then ${where} may answer slowly, and another transfer into ${it} waits its turn. This tab doesn't need to stay open for it.`;
};
export const BLOB_SUCCESS = ['OK', 'Transferred', 'Consumed'];
export const BLOB_FAILURE = ['Error', 'Failed', 'Discarded'];
// The share of the progress bar the backup step takes, when there is one, and where the publish step starts.
export const BACKUP_SHARE = 20;
const PUBLISH_FROM = 95;
// The publishing target every publish goes to.
const EDGE = 'experienceedge';

const CT = 'xmc.contentTransfer.';

type ChunkSet = { ChunkSetId: string; ChunkCount: number; TotalItemCount?: number };

const infoOf = (sets: ChunkSet[]) => ({
  chunkCount: sets.reduce((n, s) => n + s.ChunkCount, 0),
  itemCount: sets.reduce((n, s) => n + (s.TotalItemCount ?? 0), 0),
});

// Children per page of the authoring API's cursor paging.
export const CHILDREN_PAGE = 1000;
// The page size goes in as a literal: the schema types `first` as PaginationAmount, not Int.
const CHILDREN_PAGE_QUERY = `query ChildPaths($path: String!, $after: String) {
  item(where: { path: $path, database: "master" }) {
    children(first: ${CHILDREN_PAGE}, after: $after) { nodes { path } pageInfo { hasNextPage endCursor } }
  }
}`;

type ChildPage = { nodes?: { path: string }[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };

// ponytail: the real limit on how many rows one transfer job takes is unverified; 10,000 keeps + Children's list (each
// child a row of its own) to a size that's known to work. Raise it once the API's limit is measured.
export const MAX_CHILDREN = 10_000;

/**
 * Every direct child's path, a page at a time; a cursor that doesn't move on ends it rather than looping. Refuses an
 * item with more than MAX_CHILDREN children.
 */
async function childPaths(client: SdkClient, env: Env, path: string, signal?: AbortSignal): Promise<string[]> {
  const paths: string[] = [];
  let after: string | null = null;
  for (;;) {
    signal?.throwIfAborted();
    const children: ChildPage | undefined = (await graphql(client, env, CHILDREN_PAGE_QUERY, { path, after }))?.item?.children;
    paths.push(...(children?.nodes ?? []).map((n) => n.path));
    if (paths.length > MAX_CHILDREN) {
      throw new Error(`${path} has more than ${num(MAX_CHILDREN)} children, too many for + Children: pick + Everything below for it instead.`);
    }
    const next: string | null = children?.pageInfo?.hasNextPage ? (children.pageInfo.endCursor ?? null) : null;
    if (!next || next === after) return paths;
    after = next;
  }
}

const pathKey = (path: string) => path.replace(/\/+$/, '').toLowerCase();

/**
 * Replaces each ItemAndChildren row with the item and each of its direct children as single items, read from the
 * source now. A child the queue also lists on its own keeps that row instead.
 */
export async function expandTrees(client: SdkClient, env: Env, trees: DataTree[], cb: RunCallbacks, signal?: AbortSignal) {
  const listed = new Set(trees.map((t) => pathKey(t.itemPath)));
  const out: DataTree[] = [];
  for (const t of trees) {
    if (t.scope !== 'ItemAndChildren') {
      out.push(t);
      continue;
    }
    signal?.throwIfAborted();
    const children = await childPaths(client, env, t.itemPath, signal);
    // Replacing a child's tree would delete what lies below it, which + Children leaves out: replace each item only.
    const merge = t.mergeStrategy === 'OverrideExistingTree' ? 'OverrideExistingItem' : t.mergeStrategy;
    const single = (itemPath: string): DataTree => ({ itemPath, scope: 'SingleItem', mergeStrategy: merge });
    out.push(single(t.itemPath), ...children.filter((c) => !listed.has(pathKey(c))).map(single));
    cb.onLog(`Including ${num(children.length)} children of ${t.itemPath}.`, 'info');
  }
  return out;
}

export function parseIsMedia(header: string | null): boolean {
  return header?.match(/IsMedia\s*=\s*(true|false)/i)?.[1].toLowerCase() === 'true';
}

/** Items Sitecore wrote into a package, and those it skipped (failed or filtered out). */
export type Tally = { processed: number; skipped: number };

// The chunk download's Content-Disposition also carries ItemsProcessed and ItemsSkipped; 0 when it doesn't say.
export function parseItemCounts(header: string | null): Tally {
  const count = (name: string) => Number(header?.match(new RegExp(`${name}\\s*=\\s*"?(\\d+)`, 'i'))?.[1] ?? 0);
  return { processed: count('ItemsProcessed'), skipped: count('ItemsSkipped') };
}

const num = (n: number) => n.toLocaleString('en-US');

/** The warning for items Sitecore skipped while packaging on `from`; `noun` is what the package is for. */
export const skippedWarning = ({ processed, skipped }: Tally, from: string, noun: string) =>
  `Sitecore skipped ${num(skipped)} of ${num(processed + skipped)} items while packaging on ${from} (items that failed or were filtered out). Check those items before relying on this ${noun}.`;

// Per-request timeouts (the client's default is 5 min), only on calls that are safe to repeat: a timeout there is
// retried like a busy answer. Creating, assembling, importing and publishing keep the default and are never repeated.
export const REQUEST_TIMEOUT = { chunkMs: 120_000, statusMs: 30_000 };

// The most a multi-target transfer keeps of the source's chunks, to copy to its later targets.
export const CHUNK_CACHE = { maxBytes: 512 * 1024 * 1024 };

// Brief failures worth another try: a busy or unreachable service, or the SDK's own request timeout
// (CoreError TIMEOUT, "[client SDK] Request timed out"), which `call` wraps without a status, keeping its code.
const TRANSIENT = [429, 502, 503, 504];
const isTransient = (e: unknown): e is SdkError =>
  e instanceof SdkError &&
  (e.status === undefined ? e.code === 'TIMEOUT' || /request timed out/i.test(e.message) : TRANSIENT.includes(e.status));
const busy = (env: Env, e: SdkError) => (e.status ? `${env.name} answered HTTP ${e.status}.` : `${env.name} didn't answer in time.`);

// Runs `fn`, and again after each wait in TIMING.retryMs while it fails briefly. Only for calls that are safe to repeat.
export async function retrying<T>(env: Env, cb: RunCallbacks, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const wait = TIMING.retryMs[attempt];
      if (wait === undefined || !isTransient(e)) throw e;
      cb.onLog(`${busy(env, e)} Trying again in ${wait / 1000} s.`, 'warning');
      await sleep(wait, signal);
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitForPackage(
  client: SdkClient,
  env: Env,
  transferId: string,
  cb: RunCallbacks,
  signal?: AbortSignal,
  allowEmpty = false,
): Promise<ChunkSet[]> {
  const deadline = Date.now() + TIMING.statusTimeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const data = await retrying(env, cb, signal, () =>
      call<{ State?: string; ChunkSetsMetadata?: ChunkSet[] }>(client, env, 'query', CT + 'getContentTransferStatus', { path: { transferId } }, REQUEST_TIMEOUT.statusMs),
    ).then(
      (r) => r.data,
      (e) => {
        // Sitecore answers 404 until the job is registered: keep polling.
        if (e instanceof SdkError && e.status === 404) return undefined;
        throw e;
      },
    );
    if (data?.State === 'Completed') {
      const sets = data.ChunkSetsMetadata ?? [];
      if (!allowEmpty && !sets.some((s) => s.ChunkCount > 0)) throw new Error('Source returned no content for the selected paths. Check that they exist.');
      return sets;
    }
    if (data?.State === 'Failed') throw new Error('The source environment reported the transfer as Failed.');
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the source package.');
    await sleep(TIMING.pollMs, signal);
  }
}

// ConsumeFile wants a location with a scheme, and the assembled package lives in blob storage, so a bare
// `ContentTransferFileName` becomes `blob://<name>`. GetBlobState looks the blob up by its plain name.
const packageLocation = (name: string) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(name) ? name : `blob://${name}`);

export async function consumeFiles(
  client: SdkClient,
  env: Env,
  database: string,
  files: string[],
  signal?: AbortSignal,
  onAccepted?: () => void,
) {
  for (const fileName of files) {
    await whenStored(client, env, fileName, signal);
    signal?.throwIfAborted();
    await call(client, env, 'query', CT + 'consumeFile', { query: { databaseName: database, fileName: packageLocation(fileName) } });
    onAccepted?.();
  }
}

// States in which an assembled file is stored and can be imported (or already has been).
const STORED = ['Uploaded', ...BLOB_SUCCESS, 'TransferredWithErrors'];

/**
 * Waits until the target reports `fileName` stored (Uploaded) before it's imported, as tern does, and fails if the
 * target couldn't store it. Brief failures and states it doesn't know count as "not yet". After
 * TIMING.uploadedWaitMs it goes ahead anyway, as the app did before it waited.
 */
async function whenStored(client: SdkClient, env: Env, fileName: string, signal?: AbortSignal) {
  const deadline = Date.now() + TIMING.uploadedWaitMs;
  for (;;) {
    signal?.throwIfAborted();
    const data = await call(client, env, 'query', CT + 'getBlobState', { query: { fileName } }, REQUEST_TIMEOUT.statusMs).then(
      (r) => r.data,
      (e) => {
        if (!isTransient(e) && !(e instanceof SdkError && e.status === 404)) throw e;
        return undefined;
      },
    );
    const status = importState(data);
    if (STORED.includes(status)) return;
    if (BLOB_FAILURE.includes(status)) {
      const detail = (data as { Error?: unknown } | undefined)?.Error;
      throw new Error(`${env.name} couldn't store ${fileName}: ${status}${typeof detail === 'string' && detail ? ` (${detail.slice(0, 300)})` : ''}`);
    }
    if (Date.now() >= deadline) return;
    await sleep(TIMING.pollMs, signal);
  }
}

// The SDK types GetBlobState as `{ status }`, but the Item Transfer API reports `BlobState`; accept either.
const importState = (data: unknown): string => {
  const d = (data ?? {}) as Record<string, unknown>;
  const value = [d.status, d.Status, d.BlobState, d.blobState].find((v) => typeof v === 'string');
  return typeof value === 'string' ? value : '';
};

// Stands in for the import state while the target fails briefly.
const BUSY = Symbol('busy');

/** `items[i]`: how many items `files[i]` holds, which lengthens its wait (TIMING.msPerItem each). */
export async function verifyFiles(client: SdkClient, env: Env, files: string[], cb: RunCallbacks, signal?: AbortSignal, items: number[] = []) {
  for (const [i, fileName] of files.entries()) {
    const deadline = Date.now() + TIMING.verifyTimeoutMs + (items[i] ?? 0) * TIMING.msPerItem;
    let last: string | typeof BUSY | undefined;
    for (;;) {
      signal?.throwIfAborted();
      // A brief failure here says nothing about the import: count it as still importing and poll on.
      const data = await call(client, env, 'query', CT + 'getBlobState', { query: { fileName } }, REQUEST_TIMEOUT.statusMs).then(
        (r) => r.data,
        (e) => {
          if (!isTransient(e)) throw e;
          if (last !== BUSY) cb.onLog(`${busy(env, e)} Checking the import again.`, 'warning');
          return BUSY;
        },
      );
      if (data === BUSY) {
        last = BUSY;
        if (Date.now() >= deadline) throw new Error('Timed out waiting for the import to finish.');
        await sleep(TIMING.pollMs, signal);
        continue;
      }
      const status = importState(data);
      // Show what the target reports whenever it changes, so an unexpected state is visible rather than a silent wait.
      if (status !== last) cb.onLog(`${env.name} import state: ${JSON.stringify(data).slice(0, 300)}`, 'info');
      last = status;
      if (BLOB_SUCCESS.includes(status)) {
        cb.onLog(`Imported ${fileName} (${status}).`, 'success');
        break;
      }
      if (status === 'TransferredWithErrors') {
        throw new Error(`${env.name} imported the package with errors (TransferredWithErrors). Check the item transfer details on ${env.name}.`);
      }
      if (BLOB_FAILURE.includes(status)) {
        const detail = (data as { Error?: unknown } | undefined)?.Error;
        throw new Error(`Import failed on ${env.name}: ${status}${typeof detail === 'string' && detail ? ` (${detail.slice(0, 300)})` : ''}`);
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the import to finish.');
      await sleep(TIMING.pollMs, signal);
    }
  }
}

// Best-effort: never throws, and ignores the abort signal so a cancelled run still cleans up.
export async function cleanup(client: SdkClient, envs: Env[], transferId: string, cb: RunCallbacks) {
  for (const env of envs) {
    try {
      await call(client, env, 'mutate', CT + 'deleteContentTransfer', { path: { transferId } });
    } catch (e) {
      cb.onLog(`Cleanup failed on ${env.name}: ${e instanceof Error ? e.message : String(e)}`, 'warning');
    }
  }
}

type Steps = { begin(i: number, message: string): void; done(percent: number): void };

// The targets that accepted an import, and the one among them still importing (accepted, not yet verified), if any.
type Imports = { accepted: Env[]; unverified?: Env };

// Shared step bookkeeping: marks the running step failed on error, logs `Cancelled.` on abort,
// returns `failed`, and cleans up `envs` as they stand at the end (the body may add to them; never a target that
// accepted an import). A target still importing
// (`imports.unverified`) may finish anyway, so a failure or cancel also warns about it.
export async function runSteps<T>(
  client: SdkClient,
  envs: Env[],
  transferId: string,
  cb: RunCallbacks,
  signal: AbortSignal | undefined,
  failed: T,
  body: (steps: Steps) => Promise<T>,
  imports: Imports = { accepted: [] },
): Promise<T> {
  let step = 0;
  const steps: Steps = {
    begin(i, message) {
      step = i;
      cb.onStepChange(i, 'running');
      cb.onLog(message, 'info');
    },
    done(percent) {
      cb.onStepChange(step, 'done');
      cb.onProgress(percent);
    },
  };
  try {
    return await body(steps);
  } catch (e) {
    cb.onStepChange(step, 'fail');
    if (signal?.aborted) cb.onLog('Cancelled.', 'warning');
    else cb.onLog(e instanceof Error ? e.message : String(e), 'error');
    if (imports.unverified) {
      cb.onLog(`${imports.unverified.name} may still finish importing; check it before running again.`, 'warning');
    }
    return failed;
  } finally {
    // A target imports from the package it assembled under this transfer and keeps syncing in the background
    // after GetBlobState reports Consumed; deleting the transfer there removes that package and the unsynced items.
    await cleanup(client, envs.filter((e) => !imports.accepted.includes(e)), transferId, cb);
  }
}

// consumeFiles' onAccepted for `env`: it has accepted an import and is importing until verified.
const accepted = (imports: Imports, env: Env) => () => {
  if (!imports.accepted.includes(env)) imports.accepted.push(env);
  imports.unverified = env;
};

// Downloads one chunk, adding its item counts to `tally` when given. `itemCount` is its ItemsProcessed, when it says.
async function fetchChunk(
  client: SdkClient,
  env: Env,
  transferId: string,
  chunksetId: string,
  chunkId: number,
  cb: RunCallbacks,
  signal?: AbortSignal,
  tally?: Tally,
): Promise<{ blob: Blob; isMedia: boolean; itemCount?: number }> {
  // mutate, not query: query() keeps every result in the ClientSDK cache, which would hold every chunk Blob.
  const { data, response } = await retrying(env, cb, signal, () =>
    call<Blob>(client, env, 'mutate', CT + 'getChunk', { path: { transferId, chunksetId, chunkId } }, REQUEST_TIMEOUT.chunkMs),
  );
  // Never pass a non-binary body on to a target or a package.
  if (!(data instanceof Blob)) throw new Error(`${env.name} returned no data for chunk ${chunkId + 1} of chunk set ${chunksetId}.`);
  const header = response?.headers.get('content-disposition') ?? null;
  const { processed, skipped } = parseItemCounts(header);
  if (tally) {
    tally.processed += processed;
    tally.skipped += skipped;
  }
  return { blob: data, isMedia: parseIsMedia(header), itemCount: /ItemsProcessed/i.test(header ?? '') ? processed : undefined };
}

// Saving the same chunk index again overwrites it, so a save is safe to retry.
const saveChunk = (client: SdkClient, env: Env, cb: RunCallbacks, signal: AbortSignal | undefined, params: Parameters<typeof call>[4]) =>
  retrying(env, cb, signal, () => call(client, env, 'mutate', CT + 'saveChunk', params, REQUEST_TIMEOUT.chunkMs));

async function completeSets(client: SdkClient, env: Env, transferId: string, chunksetIds: string[], signal?: AbortSignal) {
  const files: string[] = [];
  for (const chunksetId of chunksetIds) {
    signal?.throwIfAborted();
    const { data } = await call<{ ContentTransferFileName?: string }>(
      client, env, 'mutate', CT + 'completeChunkSetTransfer', { path: { transferId, chunksetId } },
    );
    if (!data?.ContentTransferFileName) throw new Error(`${env.name} returned no file name for chunk set ${chunksetId}.`);
    files.push(data.ContentTransferFileName);
  }
  return files;
}

// Creates the content transfer job for `dataTrees` on `env`, which packages them there. Returns the trees as sent
// (+ Children expanded).
async function createJob(client: SdkClient, env: Env, transferId: string, dataTrees: DataTree[], cb: RunCallbacks, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const sent = await expandTrees(client, env, dataTrees, cb, signal);
  await call(client, env, 'mutate', CT + 'createContentTransfer', { body: { transferId, configuration: { dataTrees: sent } } });
  return sent;
}

// The target's language names, to publish every language; English when it lists none.
async function languagesOf(client: SdkClient, env: Env): Promise<string[]> {
  const { data } = await call<{ name?: string | null }[]>(client, env, 'query', 'xmc.sites.listLanguages', {});
  const names = (Array.isArray(data) ? data : []).map((l) => l.name).filter((n): n is string => !!n);
  return names.length ? names : ['en'];
}

// Values go in as variables, each field on its own so no input type name is needed. Each is declared non-null (lists
// of non-null), which fits a field of that type whatever its own nullability.
// Literals, not variables: these input types were verified live only in this form.
const publishMutation = (paths: string[], subItems: boolean, languages: string[]) => `mutation {
  publishItem(input: {
    sourceDatabase: ${JSON.stringify(DATABASE)}
    targetDatabases: ${JSON.stringify([EDGE])}
    rootItemPaths: ${JSON.stringify(paths)}
    publishSubItems: ${subItems}
    publishRelatedItems: false
    publishItemMode: SMART
    languages: ${JSON.stringify(languages)}
    displayName: "Content Transfer"
  }) { operationId }
}`;
const statusQuery = (id: string) => `query { publishingStatus(publishingOperationId: ${JSON.stringify(id)}) { state isDone isFailed processed } }`;

async function waitForPublish(client: SdkClient, env: Env, id: string, cb: RunCallbacks, signal?: AbortSignal) {
  const deadline = Date.now() + TIMING.publishTimeoutMs;
  let shown: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const s = (await retrying(env, cb, signal, () => graphql(client, env, statusQuery(id), {}, undefined, REQUEST_TIMEOUT.statusMs)))?.publishingStatus;
    if (s?.isFailed) throw new Error(`${env.name} reported the publish as failed (${s.state ?? 'FAILED'}).`);
    if (typeof s?.processed === 'number' && s.processed !== shown) {
      shown = s.processed;
      cb.onLog(`Published ${s.processed} items`, 'info');
    }
    if (s?.isDone) return;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the publish to finish.');
    await sleep(TIMING.pollMs, signal);
  }
}

// Experience Edge's delivery API: each item by path in each language (aliased e<path index>_<language index>), null
// where Edge doesn't have it.
const edgeQuery = (paths: string[], languages: string[]) =>
  `query {\n${paths
    .flatMap((p, i) => languages.map((l, j) => `  e${i}_${j}: item(path: ${JSON.stringify(p)}, language: ${JSON.stringify(l)}) { id }`))
    .join('\n')}\n}`;
// Lookups per Edge query, to keep each one small: fewer paths as languages grow, at least one.
const EDGE_BATCH = 50;

/**
 * Looks for `paths` on Experience Edge (via `env`'s live context) in each of `languages`, every TIMING.pollMs until all
 * are there or TIMING.edgeTimeoutMs passes, and logs what it found. An item counts as there in any language: it need not
 * have a version in all of them. Edge can lag behind a publish, so it only ever logs: nothing here fails the step,
 * except a cancel.
 */
async function checkEdge(client: SdkClient, env: Env, paths: string[], languages: string[], cb: RunCallbacks, signal?: AbortSignal) {
  if (!env.liveContextId) {
    cb.onLog(`Skipped the Experience Edge check: the app has no live context for ${env.name}.`, 'info');
    return;
  }
  const live = { ...env, contextId: env.liveContextId };
  const all = [...new Set(paths)];
  let missing = all;
  const deadline = Date.now() + TIMING.edgeTimeoutMs;
  const perQuery = Math.max(1, Math.floor(EDGE_BATCH / languages.length));
  try {
    for (;;) {
      const still: string[] = [];
      for (let i = 0; i < missing.length; i += perQuery) {
        const batch = missing.slice(i, i + perQuery);
        const data = (await graphql(client, live, edgeQuery(batch, languages), {}, 'xmc.live.graphql')) ?? {};
        still.push(...batch.filter((_, k) => !languages.some((_, j) => data[`e${k}_${j}`]?.id)));
      }
      missing = still;
      if (!missing.length || Date.now() >= deadline) break;
      await sleep(TIMING.pollMs, signal);
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    const reason = (e instanceof Error ? e.message : String(e)).replace(/\.?$/, '.');
    cb.onLog(`Skipped the Experience Edge check: ${reason}`, 'info');
    return;
  }
  if (!missing.length) {
    cb.onLog(all.length === 1 ? 'The item is on Experience Edge.' : `All ${num(all.length)} items are on Experience Edge.`, 'success');
    return;
  }
  const more = missing.length > 5 ? ` and ${num(missing.length - 5)} more` : '';
  cb.onLog(
    `Not on Experience Edge yet: ${missing.slice(0, 5).join(', ')}${more}. They may still be processing, or may not be publishable (for example, not approved in workflow).`,
    'warning',
  );
}

/**
 * The publish step: publishes `trees` from master to Experience Edge on `env`, in `languages` (by default every language
 * it has), and waits. "+ Everything below" rows go with their subitems; the rest (with + Children expanded, on `env` when
 * `expand`) one by one. Related items aren't published. A failure is logged and marks the step failed but doesn't fail
 * the run: the import stands. Once published, it checks that each row's own item is on Experience Edge (checkEdge).
 * Progress is `end` once it's over.
 */
export async function publishStep(
  client: SdkClient,
  env: Env,
  trees: DataTree[],
  cb: RunCallbacks,
  step: number,
  expand: boolean,
  end: number,
  signal?: AbortSignal,
  languages?: string[],
) {
  try {
    const list = expand ? await expandTrees(client, env, trees, cb, signal) : trees;
    const langs = languages ?? (await languagesOf(client, env));
    const groups: [boolean, string[]][] = [
      [true, list.filter((t) => t.scope === 'ItemAndDescendants').map((t) => t.itemPath)],
      [false, list.filter((t) => t.scope !== 'ItemAndDescendants').map((t) => t.itemPath)],
    ];
    for (const [subItems, paths] of groups) {
      if (!paths.length) continue;
      signal?.throwIfAborted();
      const id: string | undefined = (await graphql(client, env, publishMutation(paths, subItems, langs), {}))?.publishItem?.operationId;
      if (!id) throw new Error(`${env.name} didn't start the publish.`);
      await waitForPublish(client, env, id, cb, signal);
    }
    cb.onLog('Published to Experience Edge.', 'success');
    await checkEdge(client, env, trees.map((t) => t.itemPath), langs, cb, signal);
    cb.onStepChange(step, 'done');
  } catch (e) {
    if (signal?.aborted) throw e;
    cb.onStepChange(step, 'fail');
    const reason = (e instanceof Error ? e.message : String(e)).replace(/\.?$/, '.');
    cb.onLog(`Publishing to Experience Edge didn't finish: ${reason} Publish the items from Pages instead.`, 'error');
  }
  cb.onProgress(end);
}

// Every chunk of a package, in order: its chunk set's index and the set, and its own index in the set.
const chunkList = (sets: ChunkSet[]) =>
  sets.flatMap((set, chunkSet) => Array.from({ length: set.ChunkCount }, (_, index) => ({ chunkSet, set, index })));

// Downloads every chunk of a ready package, PARALLEL at a time, with the item counts its chunks report; `onChunk(n, total)`
// runs as the nth chunk (1-based) starts.
async function downloadChunks(
  client: SdkClient,
  env: Env,
  transferId: string,
  sets: ChunkSet[],
  cb: RunCallbacks,
  onChunk: (n: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ chunks: ChunkData[]; tally: Tally }> {
  const all = chunkList(sets);
  const chunks: ChunkData[] = [];
  const tally = { processed: 0, skipped: 0 };
  let started = 0;
  await inParallel(all, async ({ chunkSet, set, index }, i) => {
    onChunk(++started, all.length);
    const { blob, isMedia, itemCount } = await fetchChunk(client, env, transferId, set.ChunkSetId, index, cb, signal, tally);
    chunks[i] = { chunkSet, index, isMedia, data: blob, itemCount };
  }, signal);
  return { chunks, tally };
}

// The package's item list. The ID is only metadata: a failed lookup leaves it empty rather than failing the package.
async function packageItems(client: SdkClient, env: Env, dataTrees: DataTree[], signal?: AbortSignal): Promise<PackageItem[]> {
  const items: PackageItem[] = [];
  for (const t of dataTrees) {
    signal?.throwIfAborted();
    const id = (await fetchItemId(client, env, t.itemPath).catch(() => null)) ?? '';
    items.push({ path: t.itemPath, id, scope: t.scope, mergeStrategy: t.mergeStrategy });
  }
  return items;
}

/**
 * What to back up from the target before a transfer, so that installing the backup puts it back: every row that can
 * overwrite (not "Keep what's there"), and with a pre-flight check only items the target has as the same item.
 * A tree comes back with "Replace it and everything below", which also removes what the transfer added under it.
 */
export function backupTreesFor(trees: DataTree[], checks?: Map<string, ItemCheck>): DataTree[] {
  return trees.flatMap((t): DataTree[] => {
    if (t.mergeStrategy === 'KeepExistingItem') return [];
    if (checks && checks.get(t.itemPath)?.onTarget !== 'same') return [];
    return t.scope === 'ItemAndDescendants'
      ? [{ itemPath: t.itemPath, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' }]
      : [{ itemPath: t.itemPath, scope: t.scope, mergeStrategy: 'OverrideExistingItem' }];
  });
}

// Exports `trees` from the target under a job of its own, which is always cleaned up: it is never imported anywhere.
// Returns null when the target has none of them. `pct` maps the backup's own 0–100 onto the progress bar.
export async function backUp(
  client: SdkClient,
  target: Env,
  trees: DataTree[],
  cb: RunCallbacks,
  pct: (p: number) => number,
  signal?: AbortSignal,
): Promise<Blob | null> {
  const backupId = crypto.randomUUID();
  try {
    await createJob(client, target, backupId, trees, cb, signal);
    const sets = await waitForPackage(client, target, backupId, cb, signal, true);
    if (!sets.some((s) => s.ChunkCount > 0)) return null;
    const { chunks, tally } = await downloadChunks(client, target, backupId, sets, cb, (n, total) => {
      cb.onLog(`Backup chunk ${n} / ${total}`, 'info');
      cb.onProgress(pct((100 * (n - 1)) / total));
    }, signal);
    if (tally.skipped > 0) cb.onLog(skippedWarning(tally, target.name, 'backup'), 'warning');
    const zip = await buildPackage(chunks, await packageItems(client, target, trees, signal));
    signal?.throwIfAborted();
    return zip;
  } finally {
    await cleanup(client, [target], backupId, cb);
  }
}

/**
 * A transfer's steps in run order: every backup first (so nothing is written to any target until all are backed up),
 * then the source's package, then each target in turn: Copy, Assemble, Import, Verify and, with `publish`, Publish,
 * starting at `targetAt[k]`. With one target, Import, Verify and Publish don't repeat its name.
 */
export function transferSteps(source: Env, targets: TransferTarget[], publish = false) {
  const backups = targets.filter((t) => t.backup?.length);
  const on = (env: Env) => (targets.length > 1 ? ` on ${env.name}` : '');
  const first = backups.length + 2;
  return {
    labels: [
      ...backups.map((t) => `Back up ${t.env.name}`),
      `Create job on ${source.name}`,
      'Package content',
      ...targets.flatMap(({ env }) => [
        `Copy chunks to ${env.name}`,
        `Assemble package on ${env.name}`,
        `Import into ${DATABASE}${on(env)}`,
        `Verify${on(env)}`,
        ...(publish ? [`Publish to Experience Edge${on(env)}`] : []),
      ]),
    ],
    targetAt: targets.map((_, k) => first + k * (publish ? 5 : 4)),
    /** The first target's Import step: Cancel is only safe until it starts. */
    firstImport: first + 2,
  };
}

// Maps 0–100 onto a part of the progress bar.
const span = (a: number, b: number) => (p: number) => Math.round(a + ((b - a) * p) / 100);

export async function runTransfer(
  client: SdkClient,
  /**
   * `targets`: where to import, in order, each with what to back up there first.
   * `publish`: publish what was sent to Experience Edge on each target, right after its import.
   * A failure stops the run: the targets before it keep the content, the ones after it are left alone.
   */
  opts: { source: Env; targets: TransferTarget[]; database: string; dataTrees: DataTree[]; publish?: boolean },
  cb: RunCallbacks,
  signal?: AbortSignal,
): Promise<boolean> {
  const { source, targets, database, dataTrees, publish = false } = opts;
  const { targetAt } = transferSteps(source, targets, publish);
  const backups = targets.filter((t) => t.backup?.length);
  // Progress: the backups share the first BACKUP_SHARE, the source's package takes 15% of the rest, and the targets
  // split what's left, each with its publish at the end of its part.
  const from = backups.length ? BACKUP_SHARE : 0;
  const packaged = from + (100 - from) * 0.15;
  const pkg = span(from, packaged);
  const share = (100 - packaged) / targets.length;
  const transferId = crypto.randomUUID();
  const imports: Imports = { accepted: [] };
  // Where this transfer exists, to clean up: the source, and each target once chunks start going to it.
  const envs = [source];
  return runSteps(client, envs, transferId, cb, signal, false, async ({ begin, done }) => {
    for (const [i, { env, backup }] of backups.entries()) {
      const pct = span((BACKUP_SHARE * i) / backups.length, (BACKUP_SHARE * (i + 1)) / backups.length);
      begin(i, `Backing up ${env.name}.`);
      const zip = await backUp(client, env, backup!, cb, pct, signal).catch((e) => {
        if (signal?.aborted) throw e;
        const reason = (e instanceof Error ? e.message : String(e)).replace(/\.?$/, '.');
        throw new Error(`Backup of ${env.name} failed: ${reason} Nothing was written to ${env.name}; to transfer without a backup, untick it on Review.`);
      });
      if (zip) {
        cb.onBackup?.(zip, env);
        cb.onLog(`Backed up ${env.name}.`, 'success');
      } else cb.onLog(`Nothing on ${env.name} to back up.`, 'info');
      done(pct(100));
    }

    const o = backups.length;
    begin(o, `Creating transfer job on ${source.name}.`);
    const sent = await createJob(client, source, transferId, dataTrees, cb, signal);
    done(pkg(33));

    begin(o + 1, `Waiting for ${source.name} to build the package.`);
    const sets = await waitForPackage(client, source, transferId, cb, signal);
    const info = infoOf(sets);
    cb.onInfo?.(info);
    done(pkg(100));
    const all = chunkList(sets);
    const total = all.length;
    // The source's item counts, from the first copy: a later target may read the same chunks again.
    const tally = { processed: 0, skipped: 0 };

    // With several targets, each chunk the first one copies is kept for the rest, so it's read from the source once.
    // ponytail: kept until CHUNK_CACHE.maxBytes in all, and any chunk beyond that is read from the source again per target;
    // spill to IndexedDB/OPFS if packages that big become common.
    const kept: { blob: Blob; isMedia: boolean }[] = [];
    let keptBytes = 0;
    for (const [k, { env: target }] of targets.entries()) {
      const whole = span(packaged + share * k, packaged + share * (k + 1));
      // The import part of this target's share, up to where its publish starts.
      const pct = (p: number) => whole(publish ? (p * PUBLISH_FROM) / 100 : p);
      const at = targetAt[k];

      begin(at, `Copying chunks from ${source.name} to ${target.name}.`);
      envs.push(target);
      let started = 0;
      let copied = 0;
      // PARALLEL chunks at a time, each read from the source and saved on the target; chunk sets are completed after.
      await inParallel(all, async ({ set, index: chunkId }, i) => {
        cb.onLog(`Copying chunk ${++started} / ${total}`, 'info');
        const path = { transferId, chunksetId: set.ChunkSetId, chunkId };
        const { blob, isMedia } =
          kept[i] ?? (await fetchChunk(client, source, transferId, set.ChunkSetId, chunkId, cb, signal, k === 0 ? tally : undefined));
        if (k === 0 && targets.length > 1 && keptBytes + blob.size <= CHUNK_CACHE.maxBytes) {
          kept[i] = { blob, isMedia };
          keptBytes += blob.size;
        }
        signal?.throwIfAborted();
        await saveChunk(client, target, cb, signal, { path, query: { isMedia }, body: blob });
        // The last target has it: nothing needs the kept copy any more.
        if (k === targets.length - 1) delete kept[i];
        cb.onProgress(pct((70 * ++copied) / total));
      }, signal);
      done(pct(70));
      if (k === 0 && tally.skipped > 0) {
        cb.onLog(skippedWarning(tally, source.name, 'transfer'), 'warning');
        cb.onInfo?.({ ...info, ...tally });
      }

      begin(at + 1, `Assembling the package on ${target.name}.`);
      const files = await completeSets(client, target, transferId, sets.map((s) => s.ChunkSetId), signal);
      done(pct(78));

      begin(at + 2, `Importing into ${database} on ${target.name}.`);
      await consumeFiles(client, target, database, files, signal, accepted(imports, target));
      done(pct(88));

      begin(at + 3, `Verifying the import on ${target.name}.`);
      // completeSets returns the files in the order of `sets`.
      await verifyFiles(client, target, files, cb, signal, sets.map((s) => s.TotalItemCount ?? 0));
      imports.unverified = undefined;
      const background = backgroundNote(info.itemCount, [target.name]);
      if (background) cb.onLog(background, 'info');
      done(pct(100));

      if (publish) {
        begin(at + 4, `Publishing to Experience Edge on ${target.name}.`);
        await publishStep(client, target, sent, cb, at + 4, false, whole(100), signal);
      }
      if (targets.length > 1) cb.onLog(`${target.name} has the content.`, 'success');
    }
    cb.onLog('Transfer complete.', 'success');
    return true;
  }, imports);
}

export async function runExport(
  client: SdkClient,
  opts: { source: Env; dataTrees: DataTree[] },
  cb: RunCallbacks,
  signal?: AbortSignal,
): Promise<Blob | null> {
  const { source, dataTrees } = opts;
  const transferId = crypto.randomUUID();
  return runSteps<Blob | null>(client, [source], transferId, cb, signal, null, async ({ begin, done }) => {
    begin(0, `Creating transfer job on ${source.name}.`);
    await createJob(client, source, transferId, dataTrees, cb, signal);
    done(10);

    begin(1, `Waiting for ${source.name} to build the package.`);
    const sets = await waitForPackage(client, source, transferId, cb, signal);
    const info = infoOf(sets);
    cb.onInfo?.(info);
    done(30);

    begin(2, `Downloading the package from ${source.name}.`);
    const { chunks, tally } = await downloadChunks(client, source, transferId, sets, cb, (n, total) => {
      cb.onLog(`Downloading chunk ${n} / ${total}`, 'info');
      cb.onProgress(Math.round(30 + (65 * (n - 1)) / total));
    }, signal);
    if (tally.skipped > 0) {
      cb.onLog(skippedWarning(tally, source.name, 'export'), 'warning');
      cb.onInfo?.({ ...info, ...tally });
    }
    const zip = await buildPackage(chunks, await packageItems(client, source, dataTrees, signal));
    signal?.throwIfAborted();
    done(100);
    cb.onLog('Export complete.', 'success');
    return zip;
  });
}

export async function runImport(
  client: SdkClient,
  /**
   * `publish`: rows to publish to Experience Edge on the target once imported (+ Children expanded there), as a last
   * step, in `publishLanguages` (by default every language the target has).
   */
  opts: { target: Env; database: string; parts: PackagePart[]; publish?: DataTree[]; publishLanguages?: string[] },
  cb: RunCallbacks,
  signal?: AbortSignal,
): Promise<boolean> {
  const { target, database, parts } = opts;
  const publish = opts.publish?.length ? opts.publish : undefined;
  const pct = (p: number) => (publish ? Math.round((p * PUBLISH_FROM) / 100) : p);
  const transferId = crypto.randomUUID();
  const imports: Imports = { accepted: [] };
  const chunksetIds = parts.map(() => crypto.randomUUID());
  return runSteps(client, [target], transferId, cb, signal, false, async ({ begin, done }) => {
    begin(0, `Uploading the package to ${target.name}.`);
    const all = parts.flatMap((part, i) => part.chunks.map((chunk, chunkId) => ({ ...chunk, chunksetId: chunksetIds[i], chunkId })));
    const total = all.length;
    let started = 0;
    let sent = 0;
    await inParallel(all, async ({ data, isMedia, chunksetId, chunkId }) => {
      cb.onLog(`Uploading chunk ${++started} / ${total}`, 'info');
      await saveChunk(client, target, cb, signal, { path: { transferId, chunksetId, chunkId }, query: { isMedia }, body: data });
      cb.onProgress(pct(Math.round((50 * ++sent) / total)));
    }, signal);
    done(pct(50));

    begin(1, `Assembling the package on ${target.name}.`);
    const files = await completeSets(client, target, transferId, chunksetIds, signal);
    done(pct(65));

    begin(2, `Importing into ${database} on ${target.name}.`);
    await consumeFiles(client, target, database, files, signal, accepted(imports, target));
    done(pct(80));

    begin(3, `Verifying the import on ${target.name}.`);
    // completeSets returns the files in the order of `parts`; a part without an item count waits the base time.
    await verifyFiles(client, target, files, cb, signal, parts.map((p) => p.itemCount ?? 0));
    imports.unverified = undefined;
    done(pct(100));

    if (publish) {
      begin(4, `Publishing to Experience Edge on ${target.name}.`);
      await publishStep(client, target, publish, cb, 4, true, 100, signal, opts.publishLanguages);
    }
    cb.onLog('Import complete.', 'success');
    return true;
  }, imports);
}

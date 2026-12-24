import type { DataTree, MergeStrategy, Scope } from '@/lib/transfer';

export const SCOPES: { value: Scope; label: string; long: string }[] = [
  { value: 'SingleItem', label: 'This item', long: 'This item only' },
  { value: 'ItemAndChildren', label: '+ Children', long: 'Item + its children' },
  { value: 'ItemAndDescendants', label: '+ Everything below', long: 'Item + everything below' },
];

export const MERGES: { value: MergeStrategy; label: string; long: string }[] = [
  { value: 'OverrideExistingTree', label: 'Replace it and everything below', long: 'Replace it and everything below' },
  { value: 'OverrideExistingItem', label: 'Replace this item only', long: 'Replace this item only' },
  { value: 'KeepExistingItem', label: "Keep what's there", long: "Keep what's there" },
];

/**
 * The merge options for a scope. Replacing (deleting) everything below is only offered with "+ Everything below".
 * "+ Children" and "+ Everything below" replace each item they bring on its own, so their item-only option is renamed
 * (`childrenReplace`, `treeReplace`): "this item only" would undersell it.
 */
export const mergesFor = (scope: Scope, merges = MERGES, childrenReplace = 'Replace it and its children', treeReplace = 'Replace matching items, delete nothing') => {
  const rename = (options: typeof merges, label: string) => options.map((m) => (m.value === 'OverrideExistingItem' ? { ...m, label, long: label } : m));
  if (scope === 'ItemAndDescendants') return rename(merges, treeReplace);
  const options = merges.filter((m) => m.value !== 'OverrideExistingTree');
  return scope === 'ItemAndChildren' ? rename(options, childrenReplace) : options;
};

/** Changes the scope, moving a merge strategy the new scope doesn't offer to replacing the item (and its children). */
export const withScope = <T extends Pick<DataTree, 'scope' | 'mergeStrategy'>>(t: T, scope: Scope): T => ({
  ...t,
  scope,
  mergeStrategy: mergesFor(scope).some((m) => m.value === t.mergeStrategy) ? t.mergeStrategy : 'OverrideExistingItem',
});

/** Plain-language label for a value: short for controls, `long` for review screens and tables. */
export const labelOf = (options: { value: string; label: string; long?: string }[], value: string, long = false): string => {
  const o = options.find((o) => o.value === value);
  return (long && o?.long) || o?.label || value;
};

/** Last path segment, ignoring a trailing slash; the path itself when there is none. */
export const nameOf = (path: string): string => path.replace(/\/+$/, '').split('/').pop() || path;

/** Whether `v` is a list row as stored (a draft, a saved transfer, a history entry): path, scope and merge as strings. */
export const isTree = (v: unknown): v is DataTree => {
  const t = v as Partial<DataTree> | null;
  return typeof t?.itemPath === 'string' && typeof t.scope === 'string' && typeof t.mergeStrategy === 'string';
};

// Overwrites matching items but never deletes: deleting (and typing the target's name) is chosen per row.
export const newTree = (itemPath: string): DataTree => ({
  itemPath,
  scope: 'ItemAndDescendants',
  mergeStrategy: 'OverrideExistingItem',
});

const key = (path: string) => path.replace(/\/+$/, '');

/** Appends incoming rows whose path (ignoring a trailing slash) isn't queued yet. */
export function mergeTrees(existing: DataTree[], incoming: DataTree[]): DataTree[] {
  const seen = new Set(existing.map((t) => key(t.itemPath)));
  const added = incoming.filter((t) => {
    const k = key(t.itemPath);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return [...existing, ...added];
}

const pick = (row: Record<string, unknown>, ...names: string[]) => names.map((n) => row[n]).find(Boolean);
const oneOf = <T extends string>(options: { value: T }[], value: unknown, fallback: T) =>
  options.find((o) => o.value === value)?.value ?? fallback;

// Older lists can name LatestWin, which the API doesn't support: keep the target's item rather than fall back
// to the default, which deletes everything below.
const retired = (strategy: unknown) => (strategy === 'LatestWin' ? 'KeepExistingItem' : strategy);

/** The list as a file's text: the plain array `parseQueueJson` reads back as the same rows. */
export const queueJson = (trees: DataTree[]): string => JSON.stringify(trees, null, 2);

/** Reads a queue file: an array, `{ dataTrees }` or `{ items }`; unsupported scope/merge fall back to the defaults. */
export function parseQueueJson(text: string): DataTree[] {
  const parsed = JSON.parse(text);
  const rows = [parsed, parsed?.dataTrees, parsed?.items].find(Array.isArray);
  if (!rows) {
    throw new Error('Invalid JSON format. Expected an array of items or a dataTrees object wrapper.');
  }
  const defaults = newTree('');
  const trees = rows.flatMap((row): DataTree[] => {
    if (!row || typeof row !== 'object') return [];
    const path = pick(row, 'path', 'ItemPath', 'itemPath');
    if (typeof path !== 'string' || !path.trim()) return [];
    const tree: DataTree = {
      itemPath: path.trim(),
      scope: defaults.scope,
      mergeStrategy: oneOf(MERGES, retired(pick(row, 'strategy', 'MergeStrategy', 'mergeStrategy')), defaults.mergeStrategy),
    };
    return [withScope(tree, oneOf(SCOPES, pick(row, 'scope', 'Scope'), defaults.scope))];
  });
  if (trees.length === 0) throw new Error('No valid item paths found in JSON.');
  return trees;
}

// Sitecore Content Serialization (CLI) module files, `items.includes[]`. Values are matched ignoring case: Sitecore's own
// examples write them in both cases. Ignored is only valid in rules, but is skipped here too rather than guessed at.
// https://doc.sitecore.com/xp/en/developers/104/developer-tools/sitecore-content-serialization-configuration-reference.html
const MODULE_SCOPES = new Map<string, Scope>([
  ['singleitem', 'SingleItem'],
  ['itemandchildren', 'ItemAndChildren'],
  ['itemanddescendants', 'ItemAndDescendants'],
  ['descendantsonly', 'ItemAndDescendants'],
]);
const MODULE_PUSH = new Map<string, MergeStrategy>([
  ['createonly', 'KeepExistingItem'],
  ['createandupdate', 'OverrideExistingItem'],
  ['createupdateanddelete', 'OverrideExistingTree'],
]);

// An include's property in lower case, or the documented default when it's absent; '' when it isn't a string.
const lower = (value: unknown, fallback: string) => (value === undefined ? fallback : typeof value === 'string' ? value.toLowerCase() : '');
const times = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Whether the parsed JSON is a module file: `items` holds an `includes` array (a queue's `items` is itself an array). */
const isModule = (parsed: unknown): parsed is { items: { includes: unknown[] } } =>
  Array.isArray((parsed as { items?: { includes?: unknown } } | null)?.items?.includes);

// Rules take the include scopes but DescendantsOnly, plus Ignored (null): that item and everything below it.
const RULE_SCOPES = new Map<string, Scope | null>([...[...MODULE_SCOPES].filter(([k]) => k !== 'descendantsonly'), ['ignored', null]]);
type Rule = { path: string; scope: Scope | null; push: MergeStrategy };

// Sitecore paths ignore case.
const isUnder = (path: string, root: string) => path.toLowerCase().startsWith(`${root.toLowerCase()}/`);
const atOrUnder = (path: string, root: string) => path.toLowerCase() === root.toLowerCase() || isUnder(path, root);
/** Whether a row at `root` with `scope` reaches `path` below it. */
const reaches = (root: string, scope: Scope, path: string) =>
  isUnder(path, root) && (scope === 'ItemAndDescendants' || (scope === 'ItemAndChildren' && !path.slice(root.length + 1).includes('/')));

/**
 * Reads a Sitecore CLI module file's includes as queue rows, with a note on anything skipped or approximated.
 * - scope: DescendantsOnly becomes "+ Everything below", which also brings the item itself (the API has no descendants-only scope).
 * - allowedPushOperations (default CreateUpdateAndDelete): CreateOnly keeps, CreateAndUpdate replaces the item,
 *   CreateUpdateAndDelete replaces everything below, or just the item when the scope has no "below" to replace.
 * - Skipped: Ignored scope, a database other than master, and includes without a path or with a value Sitecore doesn't list.
 * - rules (paths relative to the include, first match wins, `*` matches whatever earlier rules didn't): each rule
 *   that isn't Ignored becomes its own row, with the include's push operations when it names none. What no rule
 *   matches stays the include's row; when `*` is Ignored that row shrinks to the include item alone, kept as it is on
 *   the target (Keep what's there) so the rules' items have a parent. The API can't leave part of a tree out, so a row
 *   that reaches into an earlier rule's path still brings it: the note names the ignored paths that end up included.
 */
function parseModule(parsed: { items: { includes: unknown[] } }, fileName: string): { trees: DataTree[]; note: string } {
  const rows: DataTree[] = [];
  let skipped = 0;
  let skippedRules = 0;
  let overlaps = 0;
  const ignoredIncluded = new Set<string>();
  let descendantsOnly = 0;
  // Adds a row, counting the earlier rules (`within`) it reaches into but can't leave out.
  const row = (itemPath: string, scope: Scope, mergeStrategy: MergeStrategy, within: Rule[]) => {
    // withScope drops a merge the scope doesn't allow (replacing everything below, for all but + Everything below).
    rows.push(withScope({ itemPath, scope, mergeStrategy }, scope));
    for (const r of within.filter((r) => reaches(itemPath, scope, r.path))) {
      if (r.scope) overlaps++;
      else ignoredIncluded.add(r.path);
    }
  };
  for (const include of parsed.items.includes) {
    const inc = (include && typeof include === 'object' ? include : {}) as Record<string, unknown>;
    const path = typeof inc.path === 'string' ? key(inc.path.trim()) : '';
    const scopeName = lower(inc.scope, 'itemanddescendants');
    const scope = MODULE_SCOPES.get(scopeName);
    const push = MODULE_PUSH.get(lower(inc.allowedPushOperations, 'createupdateanddelete'));
    if (!path || !scope || !push || lower(inc.database, 'master') !== 'master') {
      skipped++;
      continue;
    }
    if (scopeName === 'descendantsonly') descendantsOnly++;

    const rules: Rule[] = [];
    // What no rule matches: the include's own scope, unless `*` says otherwise.
    let rest: { scope: Scope | null; push: MergeStrategy } = { scope, push };
    const given: unknown[] = Array.isArray(inc.rules) ? inc.rules : [];
    for (const [i, value] of given.entries()) {
      const r = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
      const rel = typeof r.path === 'string' ? r.path.trim() : '';
      const ruleScope = RULE_SCOPES.get(lower(r.scope, ''));
      const rulePush = r.allowedPushOperations === undefined ? push : MODULE_PUSH.get(lower(r.allowedPushOperations, ''));
      if (rel === '*' && ruleScope !== undefined && rulePush) {
        // `*` takes everything earlier rules didn't match, so rules after it never apply.
        rest = { scope: ruleScope && scope, push: rulePush };
        skippedRules += given.length - i - 1;
        break;
      }
      const stripped = rel.replace(/^\/+|\/+$/g, '');
      // A path already under /sitecore is taken as it is; anything else is relative to the include.
      const full = /^\/sitecore(\/|$)/i.test(rel) ? key(rel) : `${path}/${stripped}`;
      // Not valid, or an earlier rule matches its item first.
      if (!stripped || ruleScope === undefined || !rulePush || rules.some((e) => atOrUnder(full, e.path))) {
        skippedRules++;
        continue;
      }
      rules.push({ path: full, scope: ruleScope, push: rulePush });
    }

    if (rest.scope) row(path, rest.scope, rest.push, rules);
    else if (scopeName !== 'descendantsonly' && rules.some((r) => r.scope)) row(path, 'SingleItem', 'KeepExistingItem', []);
    rules.forEach((r, i) => r.scope && row(r.path, r.scope, r.push, rules.slice(0, i)));
  }
  const trees = mergeTrees([], rows);
  const ignored = [...ignoredIncluded];
  const notes = [
    skipped && `Skipped ${skipped} (ignored, not in master or not valid).`,
    skippedRules && `Skipped ${skippedRules} ${times(skippedRules, 'rule', 'rules')} (not valid, or an earlier rule matches first).`,
    ignored.length &&
      `Rules ignore ${ignored.join(', ')}, but ${times(ignored.length, 'it is', 'they are')} inside a tree that is added (the API can't leave part of a tree out): narrow ${times(ignored.length, 'the row that brings it', 'the rows that bring them')} before you transfer.`,
    overlaps && `${overlaps} ${times(overlaps, 'rule sits', 'rules sit')} inside another row's tree, which sends ${times(overlaps, 'its', 'their')} items too.`,
    descendantsOnly &&
      `${descendantsOnly} ${times(descendantsOnly, 'was', 'were')} descendants only, so ${times(descendantsOnly, 'it was', 'they were')} added as + Everything below, which also brings the item itself.`,
  ].filter(Boolean);
  if (trees.length === 0) throw new Error(['No items to load from', `${fileName}.`, ...notes].join(' '));
  return { trees, note: [`Loaded ${trees.length} ${times(trees.length, 'item', 'items')} from ${fileName}.`, ...notes].join(' ') };
}

/** Reads a queue file or a Sitecore CLI `*.module.json`; `note` says what a module file skipped or approximated. */
export function parseQueueFile(text: string, fileName: string): { trees: DataTree[]; note?: string } {
  const parsed = JSON.parse(text);
  return isModule(parsed) ? parseModule(parsed, fileName) : { trees: parseQueueJson(text) };
}

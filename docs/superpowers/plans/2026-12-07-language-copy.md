# Copy One Language Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Transfer mode that copies one chosen language from a source environment to targets, adding or updating that language's version on items that already exist there, without touching other languages, shared fields or item IDs.

**Architecture:** A new `src/lib/language.ts` holds the engine:
- a read-only probe of the authoring GraphQL schema
- a plan of what each target gets (add, update or skip)
- the field rules
- the copy run itself

It reuses `runSteps`, the backup, `publishStep`, `inParallel`, the pre-flight, history and the report. The Flow gets a "What to copy" choice on its Route step; Content, Review and Run follow it.

**Tech Stack:** Next.js 15, React 19, TypeScript, Vitest with the fake SDK clients in `src/test/`, Marketplace SDK (`xmc.authoring.graphql`, `xmc.sites.listLanguages`).

**Spec:** `docs/superpowers/specs/2026-12-07-language-copy-design.md`

## Global Constraints

- Match by item ID. Never create items. Never write to a target item whose ID differs from the source item at that path.
- Never write: shared fields, binary blob fields, `__Revision`, `__Updated`, `__Updated by`, `__Created`, `__Created by`, `__Lock`.
- A field inheriting its standard value on the source is written with `reset: true`.
- Copy only the source's latest version in the language. On the target, add a version in the language when it has none, or else update its latest version in the language.
- Up to 5,000 items per run (`LANGUAGE_LIMIT`), with a note when the limit is reached.
- One read of the source serves every target. Writes run 8 at a time (`inParallel`).
- Retry field writes on brief failures (`retrying`). Never retry adding a version (not safe to repeat).
- A failed item doesn't stop the others. The run fails if any item failed, and Try again retries only the items not written.
- Publish uses `languages: [<language>]` and only the written items.
- Commits carry no AI attribution. Copy is plain, in the style of the existing strings.

## Review Focus

1. A target that lacks the language entirely: Start stays disabled, and "Add them to <target>" is offered (test in Task 5).
2. A source item with no version in the language: skipped and listed, and nothing is written to that item on the target (test in Task 2).
3. A field holding its standard value on the source: written with `reset: true`, never with the value (test in Task 3).
4. The run cancelled midway: no more writes start, and the log names what was written (test in Task 4).
5. Two targets where one fails on some items: the other still gets every item, and Try again retries only the failed items on the failed target (test in Task 4).

---

### Task 1: Probe the authoring API, and choose a language on the Route step

**Files:**
- Create: `src/lib/language.ts`, `src/lib/language.test.ts`
- Modify: `src/components/transfer/Flow.tsx` (Route step), `src/components/transfer/Flow.test.tsx`

**Interfaces:**
- Produces:
  - `export type LanguageApi = { itemLanguageArg: boolean; addVersion: { name: string; inputs: string[] } | null; updateInputs: string[]; itemFieldFields: string[] }`
  - `export async function probeLanguageApi(client: SdkClient, env: Env): Promise<LanguageApi>`
  - `export function missingSupport(api: LanguageApi): string[]`: plain-language gaps; empty when the copy can run.
  - Flow state `copy: { kind: 'everything' } | { kind: 'language'; language: string }`.

- [ ] **Step 1: Write the failing tests** (`language.test.ts`). A fake introspection answer gives these results:
  - `probeLanguageApi` returns `itemLanguageArg: true` when the `item` query's where-input has a `language` field.
  - It returns `addVersion: { name: 'addItemVersion', inputs: ['itemId','language', …] }` when that mutation exists, and `null` when it doesn't.
  - `updateInputs` holds `updateItem`'s input field names. `itemFieldFields` holds the field names of the item-field type (for example `name`, `value`, `containsStandardValue`).
  - `missingSupport` returns `["read an item in a given language"]` when `itemLanguageArg` is false. It returns `["add a version in a language"]` when `addVersion` is null and `updateInputs` lacks `version`. It returns `[]` when all are present.

  Flow test: choosing "One language" on Route shows a language select filled from the source's `xmc.sites.listLanguages`. "Everything" is the default.
- [ ] **Step 2: Run** `npx vitest run src/lib/language.test.ts src/components/transfer/Flow.test.tsx`. Expected: FAIL (module missing; no "What to copy").
- [ ] **Step 3: Implement.** Two introspection queries through `graphql()`:
  1. The query and mutation fields, with their argument type names.
  2. The named input and object types' fields: the `item` where-input, the `updateItem` input, the add-version input if any, and the item-field type.

  `missingSupport` holds the gap wording above. Add "What to copy" to Route: radio cards **Everything** and **One language**, with a native `<select>` of the source's languages. It appears in transfer mode only.
- [ ] **Step 4: Run** the same tests. Expected: PASS. Then run `npx vitest run --dir src` and `npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat: choose one language to copy, and probe the authoring API for it`.

**No checkpoint: the owner asked for every task in one go (2026-12-07).** Instead, the probe runs at Review time and the engine follows what it finds:
- **Reading in a language:** `item(where: { itemId, language })`. An item has no version in the language when `version` is 0 or null.
- **Adding a version:** use the add-version mutation if the probe finds one (matched by `/add\w*version/i`), passing the input names it reports. Otherwise use the Agent API (`xmc.agent.contentUpdateContent` with `language` and `createNewVersion: true`), which adds the version and writes the fields in one call.
- **Standard values:** use the item-field flag if the probe finds one (e.g. `containsStandardValue`). Otherwise compare with the template's `__Standard Values` item.
- **Gating:** `missingSupport` drives Review. Start stays disabled with the gap named, so nothing is written on an environment that can't do it.
- **Review details:** a collapsed "Authoring API support" `<details>` in Review shows the probe result, for diagnosis.

---

### Task 2: Plan what each target gets

**Files:** Modify `src/lib/language.ts`, `src/lib/language.test.ts`. Modify `src/lib/compare.ts` to export its level walker.

**Interfaces:**
- Consumes:
  - `LanguageApi`
  - `compare.ts` `childrenOf`, exported as `export async function childrenOf(client, env, parents: string[], signal?): Promise<Node[][]>` (unchanged behaviour)
- Produces:
  - `export const LANGUAGE_LIMIT = 5000`
  - `export type LanguageRow = { itemId: string; path: string; action: 'add' | 'update' | 'skip'; reason?: 'noSourceVersion' | 'notOnTarget' | 'otherItem' }`
  - `export type LanguagePlan = { rows: LanguageRow[]; truncated: boolean }`
  - `export async function sourceItems(client, source: Env, trees: DataTree[], language: string, signal?): Promise<{ items: { itemId: string; path: string; hasVersion: boolean }[]; truncated: boolean }>`
  - `export async function planTarget(client, target: Env, items: { itemId: string; path: string; hasVersion: boolean }[], language: string): Promise<LanguageRow[]>`

- [ ] **Step 1: Write the failing tests:**
  - `sourceItems` walks each row by scope:
    - `SingleItem` gives the item.
    - `ItemAndChildren` gives the item and its direct children.
    - `ItemAndDescendants` gives the whole tree.
  - It stops at `LANGUAGE_LIMIT` with `truncated: true`.
  - It marks `hasVersion: false` for an item with no version in the language.
  - `planTarget` gives:
    - `add` for a same-ID item with no version in the language
    - `update` when the target has one
    - `skip`/`notOnTarget` when the path is missing
    - `skip`/`otherItem` when the ID differs
    - `skip`/`noSourceVersion` when the source has no version (Review Focus 2)
- [ ] **Step 2: Run** `npx vitest run src/lib/language.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Walk:** reuse the exported `childrenOf`, 8 queries at a time.
  - **Target lookup:** by path in batches of aliases (`related.ts` `item()` helper), reading `itemId` and whether a version exists in the language, using the probe's answer from the checkpoint.
- [ ] **Step 4: Run** the same tests, then the full suite and `tsc`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: plan a language copy: what each target gets added, updated or skipped`.

---

### Task 3: Decide which fields to write

**Files:** Modify `src/lib/language.ts`, `src/lib/language.test.ts`.

**Interfaces:**
- Produces:
  - `export type FieldWrite = { name: string; value: string } | { name: string; reset: true }`
  - `export type FieldInfo = { name: string; value: string; shared: boolean; blob: boolean; standard: boolean }`: `standard` means the value is the standard value.
  - `export function fieldsToWrite(fields: FieldInfo[]): FieldWrite[]`
  - `export async function readLanguage(client, env: Env, itemIds: string[], language: string): Promise<Map<string, FieldInfo[]>>`
- `fieldsToWrite` drops shared fields, blob fields and the names in `NEVER_WRITE = ['__Revision','__Updated','__Updated by','__Created','__Created by','__Lock']`. A `standard` field becomes `{ name, reset: true }`.

- [ ] **Step 1: Write the failing tests:**
  - `fieldsToWrite` keeps a versioned `Title` and an unversioned `__Display name`.
  - It drops a shared field, a blob field, and each `NEVER_WRITE` name.
  - It turns a standard-value `Text` into `{ name: 'Text', reset: true }` (Review Focus 3).
  - With fake answers, `readLanguage` marks each field as shared, blob and standard. It reads sharing from the template field definitions (their `Shared`/`Unversioned` fields, through the base templates), cached once per template. It reads standard from the probe's flag, or by comparing with the template's `__Standard Values` item in the language when there's no flag.
- [ ] **Step 2: Run** `npx vitest run src/lib/language.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, reading items in batches of aliases. Blob means a field of type `Attachment` (from the field definition's `Type`).
- [ ] **Step 4: Run** the same tests, then the full suite and `tsc`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: decide which fields a language copy writes`.

---

### Task 4: The copy run

**Files:** Modify `src/lib/language.ts` and its test. Modify `src/lib/transfer.ts`:
- export `backUp` and `publishStep`
- give `publishStep` an optional `languages` argument (default: `languagesOf(env)`)

**Interfaces:**
- Consumes:
  - Tasks 2–3
  - `runSteps`, `backUp`, `publishStep`, `inParallel`, `retrying`
  - `backupTreesFor` from transfer.ts
- Produces:
  - `export function languageSteps(source: Env, targets: Env[], language: string, publish: boolean, backups: number): string[]`. Labels: `Back up <T>`…, `Read <language> from <S>`, then per target `Write <language> to <T>` and optionally `Publish <language> to Experience Edge on <T>`.
  - `export type LanguageResult = { target: Env; added: string[]; updated: string[]; skipped: LanguageRow[]; failed: { path: string; error: string }[] }`
  - `export async function runLanguageCopy(client, opts: { source: Env; targets: { env: Env; backup?: DataTree[]; only?: string[] }[]; trees: DataTree[]; language: string; publish?: boolean }, cb: RunCallbacks, signal?: AbortSignal): Promise<{ ok: boolean; results: LanguageResult[] }>`. `only` is item IDs, for Try again.

- [ ] **Step 1: Write the failing tests** (fake client):
  - It adds a version only where the plan says `add`, then writes the fields. For `update` it writes the target's latest version in the language.
  - No call ever names another language.
  - With two targets, the source is read once.
  - A failure writing one item is logged, and the others still finish. `ok` is false, and `failed` names that item (Review Focus 5).
  - `only` limits a re-run to those IDs.
  - Cancel stops new writes and logs what was written (Review Focus 4).
  - Publish is called with `languages: ['zh-CN']` and only the written items.
  - The log ends with the line `Copied Chinese (zh-CN) to PROD: 12 added, 3 updated, 4 skipped.` Use the language's display name from `listLanguages` and fall back to the code.
- [ ] **Step 2: Run** `npx vitest run src/lib/language.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `runSteps`, so cleanup and progress behave like a transfer. Adding a version is never retried.
- [ ] **Step 4: Run** the same tests, then the full suite and `tsc`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: copy one language to each target`.

---

### Task 5: Review, Run, history, report and README

**Files:**
- Modify:
  - `Flow.tsx`, `SelectionQueue.tsx` (hide the merge choice when `languageMode`)
  - `ReviewStep.tsx` (per-target language plan)
  - `RunView.tsx` (`RunKind` gains `'language'`, with its words)
  - `src/lib/diff.ts` (`fieldDiff(…, language?: string)`)
  - `src/lib/related.ts` (`scanRelated(…, language?: string)`)
  - `src/lib/history.ts` (`kind: 'language'`, `language?: string`)
  - `src/lib/report.ts` (language and outcomes)
  - `README.md`, and the tests of each
- Remove the Task 1 checkpoint JSON line.

**Interfaces:**
- Consumes: Tasks 1–4.

- [ ] **Step 1: Write the failing tests:**
  - **Review, per target:** counts and up to 20 paths each for add, update and skip, with "Show all".
    - **Show changes:** on an `update` row, it calls `fieldDiff` with the language.
    - **Start gating:** Start is disabled while the target lacks the language (the note with "Add them to <target>" shows; Review Focus 1) or while `missingSupport` is non-empty.
    - **Related content:** the related-content scan runs with the language.
  - **Run:** on failure, Try again passes `only` with the failed IDs.
  - **Restore after a language run:** the confirmation says it puts back every language of these items as it was before the run.
  - **History:** the entry has `kind: 'language'` and `language: 'zh-CN'`.
  - **Report:** it shows the language and each item's outcome.
  - **Content step:** with `languageMode`, SelectionQueue shows no "If it already exists" control.
- [ ] **Step 2: Run** `npx vitest run --dir src`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** README: a "Copy one language" section saying what's written, what's never touched, what's skipped and the 5,000-item limit.
- [ ] **Step 4: Run** `npx vitest run --dir src`, `npx tsc --noEmit` and `npx next build`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: review, run, history and report for language copies`.

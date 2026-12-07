# Copy one language: design

## Why

On PROD, the Chinese versions of some items were deleted by accident. The items and their English versions are still there. The Chinese content still exists on UAT. We need to put the Chinese versions back on PROD from UAT without changing anything in English.

More generally, a developer or QA should be able to pick one language and move only that language's content from one environment to another.

The app's normal transfer can't do this. Sitecore's Content Transfer API has no language option: every package carries all language versions of each item. With "Replace", the target's English would be overwritten with UAT's; with "Keep what's there", existing items are skipped, so the Chinese never comes back.

## Goals

- A transfer mode that copies one chosen language from a source to one or more targets, for the picked items and, by scope, their children or everything below them.
- On each target item, add the language's version where it has none, or update its latest version in that language.
- Clear review before anything is written: what will be added, updated and skipped, per target.
- The same safety as a normal transfer: a production checkbox, a backup of the target first, an optional publish (of that language only), history and a report.

## Non-goals

- Creating items. An item the target doesn't have is listed and skipped; it needs a normal transfer.
- Copying several languages in one run (run it once per language).
- Copying every version of the language. Only the source's latest version in that language is copied.
- The Pages context panel and v1 (credential-based). Only the v2 Transfer flow gets this mode.
- Media files. Binary blob fields are skipped; a media item's text fields in that language (alt text and so on) are copied.

## Anti-goals (a failure even if it "works")

- Any change to another language's versions, or to fields shared by all languages.
- Any change to an item ID, or writing to an item whose ID differs from the source item at the same path.
- Breaking standard-value inheritance: a field that inherits its standard value on the source must still inherit on the target, not get the value written into it.

"Untouched" is judged by field values: other languages' fields and shared fields read the same before and after. Item-level stamps Sitecore updates itself when a version is added or saved (`__Revision`, `__Updated`) may change, and that's fine (call made in review).

## Constraints and facts

Verified:
- The Content Transfer API has no language or version options (API spec, and tern's implementation).
- Authoring GraphQL `updateItem` takes `itemId`/`path`, `language`, `version`, `database` and `fields: [{ name, value, reset }]` (Sitecore's authoring query examples). The app reaches it credential-free through `xmc.authoring.graphql`.
- Authoring `createItem` shows no input for an item ID, so new items would get new IDs. That's why this mode never creates items.
- The Agent API's `updateContent` takes `language` and `createNewVersion` (SDK types). It's an alternative way to write if authoring GraphQL can't add a version.
- The app already has: per-target pre-flight (`onTarget` same/new/other by ID), a check for languages the target lacks with "Add them", the field diff, backup and restore, publish, history and the report.

Not verified (the builder checks these first, read-only, through the authoring GraphQL schema, e.g. an introspection query run through `xmc.authoring.graphql`, or the GraphQL IDE):
1. Reading an item in a given language: `item(where: { itemId/path, language })`, and how to tell whether the item has a version in that language (e.g. `versions`, or a version number of 0).
2. Adding a version in a language the item has none in: does `updateItem` with `language` create it, or is there an `addItemVersion` mutation? Fall back to the Agent API's `updateContent` with `createNewVersion` if neither works.
3. Which fields are shared, unversioned or versioned. Look for this on the field (`fields { nodes { ... } }`) or the template field definition (its `Shared` and `Unversioned` fields).
4. Whether a field's value comes from standard values (e.g. `containsStandardValue`), so it can be written with `reset: true` instead of a value.

If 2 or 3 can't be done, stop and come back: the design depends on them. If 4 isn't exposed, read the template's `__Standard Values` item in the language and write a field with `reset: true` when the source's value equals its standard value (call made in review).

## Approaches

- **A. Copy one language through the authoring API (chosen).** Read the source's latest version in the language and write that language's fields to the same item (same ID) on the target. Other languages and shared fields aren't touched, and items keep their IDs. Its limit: it can't create missing items, which is acceptable because the items exist on the target.
- **B. Strip the other languages out of the transfer package.** Rejected. The package is a binary format only Sitecore's .NET library reads, and a "Replace" import may wipe the target's other languages, which is the anti-goal.
- **C. Normal transfer.** Rejected. "Keep what's there" skips existing items; "Replace" overwrites the target's English.

## Design

**Where.** In the Transfer flow's Route step, a new choice, "What to copy", has two options:
- **Everything** (today's transfer, the default)
- **One language**, with a language select filled from the source's languages (`xmc.sites.listLanguages`)

The rest of the flow stays the same: Content, Review, Run. In one-language mode, each row keeps its scope (`This item`, `+ Children`, `+ Everything below`), and the "If it already exists" merge choice is hidden, since it doesn't apply.

**Which items.** Each row's item, plus its children or everything below it on the source, walked a level at a time as Compare does (parallel queries). Cap a run at 5,000 items, with a note when the cap is reached; this is the builder's call to tune.

**Matching.** By item ID. A target item at the same path with a different ID, or no target item, is skipped and listed.

**What gets written, per item:**
- Only when the source has a version in the language. Otherwise the item is skipped and listed ("No Chinese version on UAT").
- If the target has no version in the language, add one, then write it. If it has one, update its latest version in that language.
- Write the language's versioned and unversioned fields, including standard ones that are per language, such as `__Final Renderings`, `__Display name` and workflow state.
- Never write shared fields, binary blob fields, or the fields Sitecore maintains: `__Revision`, `__Updated`, `__Updated by`, `__Created`, `__Created by`, `__Lock`.
- A field inheriting its standard value on the source is written with `reset: true`.

**Review (per target).** The existing pre-flight runs alongside, plus language-mode counts and lists: versions to add, versions to update, items skipped (no version on the source, not on the target, different item), and up to 20 paths each with "show all".
- **Show changes:** for an item whose version will be updated, this opens the field diff in that language. `fieldDiff` gains a language parameter.
- **Language missing on the target:** if the target doesn't have the language at all, Start is disabled until it's added. The existing "Add them to <target>" covers it.
- **Production:** the production checkbox and backup work as today.
- **Linked items:** field values are copied as they are, so links, datasources and renderings assume the same IDs on both environments (true for environments that share content). The existing related-content scan runs on the source items in the chosen language. It lists items they use that the list doesn't bring along, such as datasources whose Chinese versions were also lost, and "Add" puts them in the list so their language versions are copied too (call made in review).

**Run.** Steps per target:
- **Back up `<target>`** (optional, as today): a full export of the items in all languages, so Restore puts back the state before the run. Restore stays all-language. After a language run, its confirmation says it also puts back every other language of these items as it was before the run, so later English edits to them would be lost (call made in review).
- **Read `<language>` from `<source>`.** One read serves every target.
- **Write `<language>` to `<target>`.**
- **Publish `<language>` to Experience Edge** (optional): `languages: [<language>]`, for the written items only. Skipped items weren't changed, so they aren't published (call made in review).
- **Speed:** reads are batched (aliases per query); writes run 8 at a time with the existing retries for brief failures.
- **Failures:** a failed item doesn't stop the others. The run ends failed if any item failed, the log names each failure, and Try again retries only the items not yet written.
- **Cancel:** cancel stops before the next item; what was written is logged.

**Result, history and report.**
- **Result:** "Copied Chinese (zh-CN) to PROD: 12 added, 3 updated, 4 skipped."
- **History:** gets `kind: 'language'` and `language`.
- **Report:** gets the language and the per-item outcome.

## Left to the builder

- The verification steps above, and recording the answers in the code comments and README.
- Batch sizes, the item cap, step labels and exact copy, in the app's existing plain style.
- Test design, using the existing fake SDK clients.

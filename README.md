# Sitecore Content Transfer Pro

A **Sitecore Marketplace app** for moving content between XM Cloud environments from inside the Sitecore UI. You pick environments by name; there are no client IDs, secrets or hosts to enter. Built with Next.js 15, the Sitecore Marketplace SDK and the Sitecore Blok design system.

---

## What it does

The app opens on **Home** ("What would you like to do?"): four actions, plus the environments the app can reach. Transfer needs at least two environments; export and install work with one.

| Action | What it does |
|---|---|
| **Transfer between environments** | Copies items from a source environment into a target environment's `master` database. |
| **Export a package** | Packages items from one environment into a `.zip` download. |
| **Install a package** | Installs a `.zip` or `.raif` package into an environment. |
| **Transfer history** | Lists what was moved into an environment, who moved it and when. |

Below them, **Saved transfers** (with two or more environments) lists the transfers saved on an environment: pick it under **Saved on** and **Show saved transfers** (nothing is read until you ask). Each shows its name, route, item count and date, with **Open** (opens the transfer on **Content** with its source, targets, list and language, and **Back up** on and **Publish** off as on any new transfer; a target the app no longer reaches, or one now blocked in its settings, is dropped) and **Delete** (asks first, then moves the item to the recycle bin). **Coming from Package Designer?** (collapsed) maps its options to this app's; see [Coming from Package Designer](#coming-from-package-designer).

The app keeps where you are in the host's URL (SDK `application.urlState`: the screen, the step, the source and the targets, or the environment Transfer history shows), so a reload or a shared link reopens that screen once the environments load (at most Review, never a run; environments the app no longer reaches are ignored). It's cleared on Home and when a run ends. The list itself is too big for the URL: it's kept in this browser (`localStorage`, per source environment) until it's sent, and a transfer or export that opens on that source without a list brings it back with **Restored your unsent list (N items) · Discard**. A list opened from a saved transfer or **Run again** doesn't replace that draft until you change it. A host without URL state, or a browser that blocks storage, just doesn't get these.

Options are shown in plain language. Each item has what it includes, `This item` (`SingleItem`), `+ Children` (`ItemAndChildren`) or `+ Everything below` (`ItemAndDescendants`), and what happens if it already exists on the target:

| Option | Value |
|---|---|
| Replace it and everything below | `OverrideExistingTree` |
| Replace this item only | `OverrideExistingItem` |
| Keep what's there | `KeepExistingItem` |

These are the three strategies the Content Transfer API lists. `LatestWin` ("Keep the newer one") isn't offered: the SDK types it but the API doesn't support it. A JSON list that still names it is read as `Keep what's there`.

Sitecore's API has no item-and-children scope, so `+ Children` is expanded when the run starts: the item and each of its direct children (read from the source at that moment) are sent as single items, and a child you also queued on its own keeps its own settings. Nested items are left alone: `+ Children` offers `Replace it and its children`, which replaces the item and each child on its own but nothing below them. `Replace it and everything below` is only offered with `+ Everything below`; switching an item to `This item` or `+ Children` moves it to `Replace this item only` or `Replace it and its children`. Each child becomes its own package on the target; children are read 1,000 at a time (the authoring API's `children(first, after)` paging). An item with more than 10,000 children stops the run with a message to use `+ Everything below` for it instead (a cap the app sets: the API's own limit on rows per job isn't known).

### Transfer

1. **Route:** pick the environment to copy **From** and one or more to copy **To** (cards; the source can't also be a target, and with one target a swap button switches them). Each card's menu (**Settings for** `<environment>`) can **Mark as production**, **test** or **dev**, or **Block as a target**; after you confirm, that is saved in the environment itself (see [Environment settings](#environment-settings)). A configured role replaces the guess from the name, and a blocked environment can't be picked as a target (also when it comes in from Run again, a saved transfer or the URL). The menu is off until the environment's settings have been read. Items are read from `master` on the source and always written to `master` on each target.
2. **Content:** tick items in the source tree, add them by path, or import a JSON list. In a transfer, **Compare with** `<target>` (next to **Browse**, one per target) compares a section of both environments from a starting path: it walks both trees a level at a time and marks each item `New on` `<source>`, `Changed` (same ID, different `__Revision`; "newer on" whichever `__Updated` is later), `Different item` (same path, different ID), `Only on` `<target>` or `Same` (hidden until shown), up to 2,000 items (8 queries at a time), with **Stop**. Tick new and changed items (or **Select all new and changed**) and **Add N to the list**: changed items as `This item` / `Replace this item only`, new ones as `This item` / `Keep what's there`, and a new item picked with everything under it as one `+ Everything below` row. It compares the default language, item by item. **Show changes** on a `Changed` row reads the item on both environments and lists the fields whose values differ (default language, latest version; `__Revision`, `__Updated` and `__Updated by` are left out): **Show values** opens a field's full value on each side, and **Show all fields** adds the unchanged ones. New items start as `+ Everything below` and `Replace matching items, delete nothing`, which overwrites the items it brings but deletes nothing (with `This item` it reads `Replace this item only`); change either per item. **Changed since** (a date) narrows Compare to items updated on the source on or after that day; items `New on` `<source>` always show, whatever their date (the status counts and **Select all new and changed** follow it too), and **Pick all shown** ticks them. When the target's history has a successful transfer from this source (the newest one) that sent the item Compare starts from, or one above it, Changed since starts on that run's day and says **Since your last transfer to** `<target>` **on** `<date>`, with **Clear**; the history is read when Compare opens, and if it can't be read the date stays empty. **Save as transfer…** asks for a name and saves the route, the list and the language on the source, under `/sitecore/system/Modules/Content Transfer/Saved` (like the history: one Folder item each, the transfer as JSON in `__Long description`); open it again from **Saved transfers** on Home. **Save list** downloads the list as `content-transfer-list-YYYY-MM-DD.json`, which **Import list** reads back. Import list also reads a Sitecore CLI `*.module.json`: each include becomes a row (`CreateOnly` → `Keep what's there`, `CreateAndUpdate` → `Replace this item only`, `CreateUpdateAndDelete` → `Replace it and everything below` on `+ Everything below` rows), `DescendantsOnly` becomes `+ Everything below` with its include's push operations, which also brings the item itself (the API has no descendants-only scope), `Ignored` and non-`master` includes are skipped. `rules` follow the CLI: paths relative to the include, first match wins, `*` matches whatever earlier rules didn't, and rules after `*` (or under an earlier rule's path) never apply. Each rule that isn't `Ignored` becomes its own row with its scope and push operations (the include's when it names none); what no rule matches stays the include's row, and when `*` is `Ignored` that row becomes the include item alone, `This item` / `Keep what's there`, so the rules' items have a parent. The API can't leave part of a tree out, so a row that reaches an ignored path still brings it: the status line names those paths to narrow by hand, along with anything else skipped or approximated.
3. **Review:** "Ready to transfer. Nothing has been written yet." It shows the route and every item, and warns when an item replaces everything below it on the target. If the target is production (configured, or its name looks like it), or any row is `Replace it and everything below` (the only rule that deletes), you must type the target's name (**Type** `<target>` **to confirm**) before **Start transfer** is enabled. So must a target whose settings couldn't be read (it may be production): Route and Review then say **Couldn't read the settings of** `<target>`, with **Retry**. Start stays off while a target's settings are still being read. A **pre-flight check** then reads both environments (nothing is written) and adds an **On** `<target>` column: `New`, `Exists`, `Different item here`, `Parent missing`, `Different parent` or `Not on` `<source>`. Notes explain each problem: items the source doesn't have (**Remove from the list**), parents the target lacks, so the item would transfer but not appear in the content tree (**Add missing parents** adds them as `This item` / `Keep what's there` before the item), parents or items that are a different item (different ID) on the target, and, for `Replace it and everything below`, the target's direct children that would be deleted. The check itself never blocks **Start**; if it can't run, Review says so. When you press **Start**, the app reads each target's settings again: if one has just been blocked as a target, or now asks for its name (marked as production, or its settings can't be read) and it wasn't typed, nothing starts and Review says why. Anything changed on Review while Start's reads run (a row, a target, the typed name) also stops it; press Start again. It also reads the picked items on each target again (ID and `__Revision`, one query per target) and compares them with what the check saw: if any was added, deleted, replaced by another item or edited there since, nothing starts and **Changed on** `<target>` **since you reviewed** lists them with **Re-run checks**. A target whose check didn't finish is skipped, and one that can't be read again counts as unchanged. It checks the items you picked and their parents, not every item below them. Rows that overwrite the same item on the target get **Show changes** (the same field diff as Compare). Alongside it, a **related-content scan** reads the picked items' fields and presentation (`__Renderings`, `__Final Renderings`) on the source for the items they use (datasources, media, links: item IDs in any form, and `/sitecore/content` or `/sitecore/media library` paths), keeps the content and media ones the list doesn't bring along, and checks the target for each. **Used by your items but not in the list** names those the target lacks (and who uses them), with **Add N missing items** (`This item` / `Keep what's there`). Of the ones the target already has as the same item, those last updated there before the source (`__Updated`, default language) are listed under **Older on** `<target>` **than on** `<source>`, with **Update N changed items** (`This item` / `Replace this item only`, nothing deleted); one edited later on the target, or whose date can't be read on either side, is only counted, like the rest. Neither action adds an item the list already has. With several targets the list is shared, so an item is offered for update only when it is older on every target (newer, unreadable or unchecked on any one, it is only counted). It scans the picked items themselves in the default language, not their descendants or what the added items use in turn; if it can't run, Review says so and the check still stands. A **template and rendering check** runs alongside it: it reads each picked item's template and the renderings and layouts in its presentation on the source, and looks each up on the target by ID. Any the target lacks are listed under **Missing on** `<target>`**: templates and renderings**, with the items that use them (they usually ship with a code deployment, so there's no Add button), and an item whose own template is missing shows `Template missing`. It also reads the picked items only; if it can't run, Review says so. Three more checks run alongside, each reported (not blocking) if it can't run: **Languages** `<target>` **doesn't have** compares the environments' languages (Sites API `listLanguages`; not each item's versions) and offers **Add them to** `<target>` (`createLanguage`; for a target that asks for its name, only once it's typed), then says what it added; **Locked on** `<target>` lists picked items locked there that the transfer would overwrite; **Not approved on** `<source>` lists picked items in a workflow state that isn't final. **Download report** (on Review and after a run) saves `transfer-report-YYYY-MM-DD-HHmm.html`: the route, the list, each target's pre-flight results and, after a run, its steps and full log (the pre-flight results then as they stood at Start). Below it, **Back up** `<target>` **first** (on by default) exports what the transfer can overwrite on the target before anything is written: each item the target already has as the same item and that isn't `Keep what's there` (a `+ Everything below` item as its whole tree, which a restore puts back exactly). It runs as the first step, downloads `backup-<target>-YYYY-MM-DD-HHmm.zip`, and stops the transfer if it fails. The result screen offers **Download backup** and **Restore** `<target>`: after asking (and, for a production target, its name typed), Restore installs the backup straight back into the target as a new run ("Restoring <target>" → "Restore complete", **Try again** if it fails). A failed transfer offers Restore only once its import had started; before that the target wasn't written. You can also install the backup yourself with **Install a package**. **Publish to Experience Edge when done** (off by default; once ticked, a note lists the picked items outside `/sitecore/content`, `/sitecore/media library` and `/sitecore/templates`, Experience Edge's default publishable roots since the SitecoreAI 1.12.21 hotfix: they won't reach Edge unless the target's `ExperienceEdge.PublishableRoots` setting includes them) adds a last step that publishes what was transferred on the target, from `master` to `experienceedge`, in every language the target has (Sites API `listLanguages`), in `SMART` mode, without related items: `+ Everything below` items with their subitems, the rest one by one. It waits for each publish (`publishingStatus`). If publishing fails, the transfer still completes; the step is marked failed and the result screen says so, so you can publish from Pages instead. When a published transfer is restored, the restore publishes what it puts back too. With nothing on the target to overwrite, Review says so instead. With several targets, Review shows each on the route, an **On** `<target>` column and pre-flight notes per target (a fix such as **Add missing parents** changes the one list every target gets), a name to type per target that asks for one, and **Back up** and **Publish** apply to every target, each backed up for what it would lose.
4. **Live progress:** percentage, chunk counter (with about how long the current step has left, once a few chunks have gone through, from the rate so far), a step timeline with durations and an activity log with **Copy log** and **Download log** (saves `<kind>-log-<target>-YYYY-MM-DD-HHmm.txt`, for when the clipboard is blocked in the XM Cloud iframe). While a run is in progress, closing or reloading the tab asks first. You can cancel until the import into the (first) target starts; after that the target finishes on its own and the app says so. With several targets every backup runs first (so nothing is written anywhere if one fails), the source packages once (each chunk is read from it once and kept in memory for the later targets, up to 512 MB in all, and let go once the last target has saved it; chunks beyond that are read again for each target), and then each target copies, assembles, imports, verifies and, if chosen, publishes in turn, in the order picked with production targets last. A failure stops the run there: **Transfer failed** says which targets got the content, and **Try again** leaves those out. Chunks are copied, downloaded and uploaded 8 at a time, status is checked every second, and each assembled file is imported once the target reports it `Uploaded` (or after a minute regardless). The import step ends when the target reports the file `Consumed`: from then on the items can be read and edited there. The target then writes them to its database in the background (about 45 s queued, then about 0.2 s per item, as measured by [tern](https://github.com/markgibbons25/tern/blob/main/docs/content.md)); for a big transfer the log and the result say about how long, that the target may answer slowly meanwhile, and that the tab needn't stay open. The wait for `Consumed` allows 30 minutes plus half a second per item (`TotalItemCount`; for an install or restore, the item counts the package records). Calls that are safe to repeat (reading and saving chunks, status and import-state checks, publish status) are retried twice on HTTP 429, 502, 503, 504 or a timeout, and are given up on after their own timeout (2 minutes for a chunk, 30 seconds for a status check) so a hung request is retried rather than waited on; creating, assembling, importing and publishing keep the app's 5-minute default and are never repeated. If the source skipped items while packaging (`ItemsSkipped` on each chunk), the log and result say how many. After publishing, the app checks that each published item is on Experience Edge (Delivery API through `xmc.live.graphql`, for up to 2 minutes) in every language the target has, counting an item there when any language has it; items not there yet (still processing, or not publishable, for example not approved in workflow) are a warning, not a failure.
5. **Complete:** a summary with items, chunks and time, then **Start another transfer** or **Back to home**. If a step fails, **Transfer failed** marks it, says why in plain words with what to do next (the app has no access to an environment, Sitecore timed out or was busy, a damaged package, a cancelled run, or else the error itself), and **Try again** returns to Review. With several backups each target gets its own **Download** `<target>` **backup** and **Restore** `<target>`, and a restore's result still offers the others.

### Copy one language

A transfer copies every language of each item: Sitecore's Content Transfer API has no language option. To put back or move just one language (say, Chinese versions deleted by accident on production, still on UAT), pick **What to copy: One language** on the Route step and choose the language from the source's languages (Sites API `listLanguages`). Changing the source clears the choice. The rest of the flow is the same, with these differences:

- **What's written:** for each picked item (and, by its scope, its children or everything below it, read from the source a level at a time), the source's latest version in that language goes to the same item, by ID, on each target, through the authoring API. A target item with no version in the language gets one added; one that has a version gets its latest version updated. The language's versioned and unversioned fields are written, including per-language standard fields such as `__Final Renderings`, `__Display name` and the workflow state, but only a field that is per-language on both sides: the target's own templates are read too, and a field they share, or don't have, isn't written. A field that inherits its standard value on the source (the authoring API's standard-value flag, such as `containsStandardValue`) is reset on the target, so it keeps inheriting; without that flag the copy can't tell, so it doesn't start.
- **What's never touched:** other languages, fields shared by all languages, item IDs, binary (blob) fields, and the fields Sitecore maintains (`__Revision`, `__Updated`, `__Updated by`, `__Created`, `__Created by`, `__Lock`). No item is ever created.
- **What's skipped, and listed:** an item with no version in the language on the source, an item the target doesn't have, and an item whose path holds a different item (another ID) on the target. A skipped item needs a normal transfer. The run also skips an item it would write nothing to there, and adds no version to it.
- **Checked before writing:** each item's field definitions are read on the source and the target before anything is written to it. An item whose template, or a base template, can't be read fails ("Couldn't read the field definitions of …") with nothing written, not even an added version. If the fields can't be written after a version was added, that version is deleted again when the authoring API has a delete-version mutation and it's the item's only version in the language; otherwise the log names the item, and the empty version must be deleted in Content Editor before the next publish. Either way the item counts as failed and isn't published.
- **Limit:** up to 5,000 items a run; Review says when a list goes past that, and the rest need another run. Only a folder's first 1,000 children are read; Review and the log say when a folder has that many, since items below it may be left out.
- **Content:** each row keeps its scope; there's no **If it exists** choice.
- **Review:** per target, the versions to add, the versions to update and the skipped items by reason, 20 paths each with **Show all**; **Show changes** on an update shows the field diff in that language, only for the fields the copy writes, a field it resets marked **Reset to standard value**. The pre-flight notes still show, and the related-content scan reads the items in that language. The app also checks the authoring API of the source and each target (read-only introspection) and keeps **Start copy** disabled while any of them lacks what the copy needs, naming the gap; **Authoring API support** (collapsed) shows what it found on each. Start is also off while a target doesn't have the language at all (**Add it to** `<target>` adds it), or while the app couldn't check that it has it. The typed confirmation works as for a transfer, but only a production target asks for it: a copy deletes nothing.
- **Back up** `<target>` **first** exports the items the copy adds to or updates, in every language. **Publish** `<language>` **to Experience Edge when done** publishes only the written items, in that language only.
- **Run:** the source is read once for every target, and writes run 8 at a time. A failed item doesn't stop the others: the run ends **Copy failed**, the log names each failure, and **Try again** copies only the items that failed, on the targets they failed on. You can cancel at any time; the copy stops before its next item. The result says, per target, how many versions were added, updated and skipped; after **Try again** it still covers every target of the first run, adding up what each run wrote, and so does the report.
- **Restore** puts back every language of the backed-up items as it was before the copy, so later edits to them, in any language, are lost; its confirmation says so. After a published copy it publishes only that language again, so other languages' unpublished edits don't go live.
- **History and report:** the history entry records the language; the report names it and lists each item's plan and, after a run, its outcome.

### Export

The same steps, with **From** only (no target). Review ends in **Create package**; **Package ready** downloads `contentTransfer-<source>-<date>.zip` automatically, and **Download package** saves it again.

### Install a package

One screen: choose a `.zip` or `.raif` file, check **What's inside** (items, what each includes and its "if it exists" rule; a bare `.raif` has no list), pick the environment to **Install into** (always written to `master`; one blocked as a target in its settings can't be picked), and type its name to confirm when it's production, its settings couldn't be read, or the package has a `Replace it and everything below` row. **Install package** runs the same live progress, then **Package installed**.

### Pages editor: Send this page

In the Pages editor context panel, the current page is shown as a compact form: **From** and **To** (nothing preselected), an **Include** select (`This page only`, `This page + child pages` or `This page + all subpages`, the default) and **If it already exists on** `<target>` (`Replace matching pages, delete nothing`, the default, which deletes nothing; `Replace this page only` with `This page only`). **Send to** `<target>` opens an inline review with the same warnings, pre-flight check (including **Add missing parents**, listed under **Also sends**, and the template and rendering check), **Show changes** when the page will overwrite the same page there, the same backup and publish choices and typed confirmation (a production target, or `Replace it and everything below`), a blocked target isn't offered in **To**, then **Start** runs it in the panel. Content is written to `master`, and nothing is written before you confirm. The page you sent stays fixed until you close the review or run, even if you open another page meanwhile.

---

## Setup

1. Install the app in **Sitecore Cloud Portal**.
2. Grant it access to **every environment you want to transfer between**. The app can only list and call environments it has been granted.
3. Map the extension points to these routes:

| Extension point | Route |
|---|---|
| Fullscreen | `/fullscreen-extension` |
| Standalone | `/standalone-extension` |
| Pages context panel | `/pages-contextpanel-extension` |

The routes only work when opened by Sitecore through an extension point, not directly in a browser. See the [Sitecore Marketplace documentation](https://doc.sitecore.com/mp/en/developers/marketplace/introduction-to-sitecore-marketplace.html).

---

## Develop

```sh
npm install
npm run dev
npm test
```

---

## How it works

Everything runs in the browser through the Marketplace SDK: `xmc.contentTransfer.*` for the transfer pipeline and `xmc.authoring.graphql` for the content tree and item IDs. Each call carries the `sitecoreContextId` of the environment it targets, and the Sitecore host authenticates it. Environments come from the app's `resourceAccess`. There are no server routes, client IDs, secrets or hosts.

The pipelines live in `src/lib/transfer.ts`:

- **Transfer:** back up each target that needs it, create job on the source, wait for the package, then for each target in turn copy every chunk to it, assemble, import into `master`, verify (and publish), then clean up the source (a target that accepted an import is left alone: it finishes syncing the import in the background).
- **Export:** create job, wait for the package, download the chunks and zip them.
- **Import:** upload the package chunks, assemble, import into `master`, verify.

A one-language copy doesn't use the Content Transfer API: `src/lib/language.ts` probes the authoring API, plans each target, and reads and writes the language's fields through `xmc.authoring.graphql`.

---

## Package format

A package is a `.zip` with three files:

| File | Content |
|---|---|
| `package-metadata.json` | `[{ ItemPath, ItemId, Scope, MergeStrategy }]`, one entry per queued item |
| `package.raif` | The transferred chunks, concatenated |
| `package-chunks.json` | `[{ chunkSet, index, isMedia, offset, length, itemCount }]`, where each chunk sits inside `package.raif`; `itemCount` (the chunk's `ItemsProcessed`) is left out when Sitecore didn't report it; `sha256` is the chunk's hex SHA-256, checked before anything is installed |

Installing a package waits for each chunk set's import by its items (`itemCount` totalled, when every chunk has one), like a transfer; without counts it waits 30 minutes. A chunk whose bytes don't match its `sha256` stops the install before anything is uploaded ("The package is damaged: chunk N doesn't match its checksum. Nothing was written."); chunks without one (older packages) aren't checked. Older zips without `package-chunks.json` still import: `package.raif` is uploaded in 1 MB slices. A bare `.raif` file imports the same way.

### Transfer history

Each transfer, one-language copy, install and Pages-panel transfer is recorded on every target it got as far as importing into (a language copy: writing to): one item per run under `/sitecore/system/Modules/Content Transfer/History` in that target's `master` (Sitecore's Folder template, created the first time; the run as JSON in `__Long description`; `__Sortorder` puts the newest first). Recording happens in the background a few seconds after the run ends and never holds it up or fails it; the log then says "Saved this run to <target>'s history." or why it couldn't. **Transfer history** on Home picks an environment and lists its runs, newest first: when, who (from the host's user), from where, how many items and the result, each expanding to its items. It reads the latest 1,000; **Refresh** reloads the list (for a run saved after it loaded). An expanded transfer or one-language copy offers **Run again** (opens the transfer on **Content** with the same source, this environment as the target and the same list) and **Send to another environment** (the same, on **Route** with no target picked). They're not offered for an install, for a run without a list, or when the source is no longer an environment the app reaches (entries record the source's id; older ones are matched by its name).

---

## Coming from Package Designer

Package Designer is retired in SitecoreAI, and creating and installing packages there is disabled (base image 1.14.4, 9 December 2026). Sitecore points to the Content Transfer API instead ([Migrating content between SitecoreAI environments](https://doc.sitecore.com/sai/en/developers/sitecoreai/deploying-sitecoreai/migrating-content-between-sitecoreai-environments.html)), which this app uses. **Transfer** copies items straight between environments; **Export a package** and **Install a package** cover a `.zip` you keep or install later. Package Designer's options, as Sitecore maps them:

| Package Designer | This app | Value |
|---|---|---|
| Add Item | `This item` | `SingleItem` |
| Add with Subitems | `+ Everything below` | `ItemAndDescendants` |
| Overwrite | Replace this item only | `OverrideExistingItem` |
| Merge (the entire tree) | Replace it and everything below | `OverrideExistingTree` |
| Skip | Keep what's there | `KeepExistingItem` |

The choice is made per item before the transfer starts, not when installing. `Replace it and everything below` is the only one that deletes items on the target (the ones it doesn't bring).

### Environment settings

Each environment can keep its own settings for the app: one item at `/sitecore/system/Modules/Content Transfer/Settings` in its `master` (Folder template, the settings as JSON in `__Long description`, e.g. `{"role":"prod","blockAsTarget":true}`), created the first time you save one from an environment card's menu on Route. A transfer, an install or a Pages-panel send reads them for every environment when it opens, and a transfer's or send's **Start** reads the targets' again. `role` (`prod`, `test` or `dev`) replaces the guess from the environment's name (`prod`, `prd`, `live`, …) for the badge, the typed confirmation and production-last ordering; `blockAsTarget` keeps the environment from being picked as a target. Saving changes only the setting you picked, keeping the rest of the item's JSON, and records the environment's `id` in it: settings whose `id` is another environment's (the item came over with a transfer) are ignored, and ones without an `id` (saved by an older version) are accepted. An environment with no settings keeps the guess; one whose settings can't be read keeps the guess for its badge, but writing to it needs its name typed until **Retry** reads them.

---

## Version 1 (classic)

The first version of the app still runs at **`/v1`**, unchanged: the credential-based dashboard (client ID, client secret and API host per environment, saved profiles, swap, demo mode) and its server routes under `/api/migrate/*`. Open it from **Open version 1 (classic)** at the bottom of Home; its **Back to version 2** link returns to the extension page you came from. It doesn't need the Marketplace SDK, so it also works in a normal browser tab, and you can register `/v1` as its own extension point in Cloud Portal.

- Its server routes need the app hosted with a Node server; on a static-only deployment the page loads but transfers can't run.
- Its styles (`src/app/v1/v1.css`) are scoped under `.v1-app`, so they don't touch version 2.
- It doesn't get version 2's checks, backup, restore, compare or publish.
- Its transfer, like version 2, copies every chunk set, sizes the import wait from the item count and warns about items skipped while packaging. Transfer, export and install retry brief 429/502/503/504 answers on calls that are safe to repeat (status and verify polls, chunk copies, the export download and install chunk uploads); creating, assembling and importing are never repeated. When an import ends `TransferredWithErrors`, it reads the Item Transfer API's `ValidationErrors` (`/api/migrate/transfer-details`, on the configured target host only) and lists up to 10.

## Limitations

- Same Sitecore Cloud organization only: the app sees only the environments it was granted.
- Light theme only.

---

## License

This project is licensed under the terms specified in the [LICENSE](LICENSE) file.

## Issues

If you encounter any issues or have suggestions for improvements, please open an issue on the [repository](https://github.com/rvadherhztl03/sitecore-content-transfer/issues).

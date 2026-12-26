/**
 * @file background.js
 * @description Background service script for the ProtonMail Labels → Tags extension.
 *
 * Synchronises ProtonMail labels to Thunderbird tags by exploiting the way
 * ProtonMail Bridge exposes labels over IMAP: each label appears as a subfolder
 * under a top-level folder named "Labels". A message that carries a label shows
 * up in both its real system folder (e.g. Inbox) and the corresponding Labels
 * subfolder. This script indexes both sets of folders, matches messages by their
 * Message-ID header, and writes Thunderbird tags accordingly.
 *
 * Sync is one-way (ProtonMail → Thunderbird) and non-incremental: every run
 * performs a full scan. pm_* tags for labels removed in ProtonMail are stripped
 * from messages on the next run.
 *
 * A run can optionally be limited to a per-account subset of folders and labels
 * (stored in storage.local, see getSelections()). With an active label selection,
 * only the selected label folders are scanned and only the selected labels' pm_*
 * tags are managed — pm_* tags of non-selected labels are left untouched.
 *
 * Reverse sync (tags → labels) is opt-in per account (reverseSyncEnabled) and writes
 * to Proton via Bridge: applying a label = messages.copy into Labels/<name>, removing
 * one = expunging the copy inside the label folder. Direction on conflicts is decided
 * by change detection against a capped per-account snapshot (syncState), not by
 * timestamps (neither side has any); conflicts resolve in favour of the Thunderbird tags.
 *
 * @requires ProtonMail Bridge (running, account added to Thunderbird via IMAP)
 * @requires Thunderbird 128+ (Manifest V3, browser.folders.query, browser.messages.tags)
 *
 * Module-level state
 * ------------------
 * @var {boolean} syncRunning    - True while a sync is in progress; blocks concurrent syncs.
 * @var {boolean} syncCancelled  - Set by a CANCEL_SYNC message; suppresses outbound
 *                                 PROGRESS/DONE/ERROR messages and causes the finally
 *                                 block to emit CANCELLED instead.
 */

let syncRunning = false;
let syncCancelled = false;

/** How many messages to refresh via messages.get() per concurrent batch. */
const MSG_REFRESH_BATCH_SIZE = 50;

/** Delay in ms after Thunderbird startup before triggering an auto-sync, to allow Bridge IMAP to connect. */
const STARTUP_SYNC_DELAY_MS = 15_000;

const tagApi = {
  list: () => browser.messages.tags.list(),
  create: (k, n, c) => browser.messages.tags.create(k, n, c),
};

/**
 * Returns all descendants of `folder` using a pre-built parent→children map.
 *
 * @param {MailFolder} folder - Root folder to start from.
 * @param {Map<string, MailFolder[]>} childrenOf - Maps MailFolderId to its direct children.
 * @param {Set<string>} [seen] - Visited folder IDs; a fresh set is created per top-level call.
 * @returns {MailFolder[]} All descendant folders in depth-first order.
 */
function collectDescendants(folder, childrenOf, seen = new Set()) {
  if (seen.has(folder.id)) return [];
  seen.add(folder.id);
  const children = childrenOf.get(folder.id) ?? [];
  return [...children, ...children.flatMap(f => collectDescendants(f, childrenOf, seen))];
}

/**
 * Fetches all messages in a folder, following pagination automatically.
 *
 * @param {MailFolder} folder - Folder to list; must have an `id` property.
 * @returns {Promise<MessageHeader[]>} Every message in the folder.
 */
async function listAllMessages(folder) {
  const messages = [];
  let page = await browser.messages.list(folder.id);
  while (page) {
    messages.push(...page.messages);
    page = page.id ? await browser.messages.continueList(page.id) : null;
  }
  return messages;
}

/**
 * Resolves ProtonMail label names to Thunderbird tag keys, creating missing tags as needed.
 *
 * Tag keys are generated as `pm_<normalized-label-name>` and are collision-safe.
 * Colors are assigned from a fixed palette, preferring slots not yet used by pm_* tags.
 * Case-variant label names that normalize to the same key share a tag and emit a warning.
 *
 * @param {Set<string>} labelNames - ProtonMail label names to resolve.
 * @returns {Promise<{ tagKeyMap: Map<string, string>, allPmKeys: Set<string> }>}
 *   `tagKeyMap` maps each label name to its Thunderbird tag key.
 *   `allPmKeys` contains every pm_* key known to Thunderbird — including keys for
 *   previously-deleted labels — so callers can strip stale tags from messages.
 */
async function buildTagKeyMap(labelNames) {
  const palette = ['#8B5CF6', '#3B82F6', '#10B981', '#F59E0B', '#EF4444', '#EC4899'];
  const existing = await tagApi.list();
  const byName = new Map(existing.map(t => [t.tag.toLowerCase(), t.key]));
  const usedKeys = new Set(existing.map(t => t.key));
  // Track colors in use by pm_* tags so new tags pick unused slots first.
  const usedPmColors = new Set(
    existing.filter(t => t.key.startsWith('pm_')).map(t => t.color?.toLowerCase()).filter(Boolean)
  );

  const allPmKeys = new Set(existing.filter(t => t.key.startsWith('pm_')).map(t => t.key));

  const tagKeyMap = new Map();
  const toCreate = [];
  const seenLower = new Map();

  for (const name of labelNames) {
    const lower = name.toLowerCase();

    if (seenLower.has(lower)) {
      console.warn(`[pm-sync] Labels "${seenLower.get(lower)}" and "${name}" both normalize to "${lower}" — "${name}" will share the same Thunderbird tag.`);
    } else {
      seenLower.set(lower, name);
    }

    const existingKey = byName.get(lower);
    if (existingKey) {
      // Reuse any existing tag with this name. Non-pm_* keys are intentionally
      // excluded from allPmKeys so phase 2 never strips a user's own tag.
      tagKeyMap.set(name, existingKey);
      continue;
    }

    // Generate a key that doesn't collide with any existing key.
    const base = 'pm_' + lower.replace(/[^a-z0-9]/g, '_');
    let key = base;
    let n = 1;
    while (usedKeys.has(key)) key = `${base}_${n++}`;

    // Pick the first palette color not yet used by a pm_* tag; cycle if all are taken.
    const color = palette.find(c => !usedPmColors.has(c.toLowerCase()))
      ?? palette[usedPmColors.size % palette.length];
    usedPmColors.add(color.toLowerCase());

    // Register key immediately so later iterations see it as taken.
    byName.set(lower, key);
    usedKeys.add(key);
    allPmKeys.add(key);
    tagKeyMap.set(name, key);
    toCreate.push({ key, name, color });
  }

  const createResults = await Promise.allSettled(
    toCreate.map(({ key, name, color }) => tagApi.create(key, name, color))
  );
  for (let i = 0; i < createResults.length; i++) {
    if (createResults[i].status === 'rejected') {
      console.warn(`[pm-sync] Failed to create tag "${toCreate[i].name}" (key: ${toCreate[i].key}): ${createResults[i].reason}`);
      tagKeyMap.delete(toCreate[i].name);
      allPmKeys.delete(toCreate[i].key);
    }
  }
  return { tagKeyMap, allPmKeys };
}

/**
 * Finds the ProtonMail Bridge "Labels" root folder among an account's top-level folders.
 *
 * @param {MailFolder[]} topLevelFolders - Top-level folders to search (case-insensitive match).
 * @returns {MailFolder|null} The Labels folder, or null if not present.
 */
function findLabelsRoot(topLevelFolders) {
  return topLevelFolders.find(f => f.name.toLowerCase() === 'labels') ?? null;
}

/**
 * Reads the per-account sync configuration from storage.local: folder selection,
 * label selection, and the reverse-sync (tags → labels) toggle.
 *
 * @param {string} accountId - MailAccount id.
 * @returns {Promise<{ selectedFolderIds: string[], selectedLabelNames: string[], reverseEnabled: boolean }>}
 *   Empty arrays mean "no limit" — sync everything (the default behavior).
 *   reverseEnabled defaults to false (extension stays read-only w.r.t. ProtonMail).
 */
async function getSelections(accountId) {
  const { folderSelection = {}, labelSelection = {}, reverseSyncEnabled = {} } =
    await browser.storage.local.get(['folderSelection', 'labelSelection', 'reverseSyncEnabled']);
  return {
    selectedFolderIds: folderSelection[accountId] ?? [],
    selectedLabelNames: labelSelection[accountId] ?? [],
    reverseEnabled: !!reverseSyncEnabled[accountId],
  };
}

/** storage.local key holding the per-account sync-state snapshot. */
const SYNC_STATE_KEY = 'syncState';

/** Max snapshot entries per account; beyond this no snapshot is stored and the
 *  next run falls back to labels-win (forward-only) because there is no base. */
const SYNC_STATE_MAX_ENTRIES = 20_000;

/** Folder names whose messages are never touched by the reverse phase — Proton and
 *  Bridge strip all labels when a message is moved to Trash (Spam likewise). */
const TRASH_SPAM = new Set(['trash', 'spam']);

/**
 * Loads the per-account sync-state snapshot: headerMessageId → [labelName, …],
 * as reconciled at the end of the last successful sync. Returns null when absent.
 */
async function loadSyncState(accountId) {
  const data = await browser.storage.local.get(SYNC_STATE_KEY);
  return (data[SYNC_STATE_KEY] && data[SYNC_STATE_KEY][accountId]) || null;
}

/**
 * Stores the per-account sync-state snapshot. If the snapshot would exceed
 * SYNC_STATE_MAX_ENTRIES, the account's entry is removed instead (next run then
 * has no base and falls back to labels-win).
 */
async function saveSyncState(accountId, state) {
  const data = await browser.storage.local.get(SYNC_STATE_KEY);
  const all = data[SYNC_STATE_KEY] || {};
  if (Object.keys(state).length > SYNC_STATE_MAX_ENTRIES) {
    delete all[accountId];
  } else {
    all[accountId] = state;
  }
  await browser.storage.local.set({ [SYNC_STATE_KEY]: all });
}

/** Set equality helper. */
function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/**
 * Permanently deletes messages (expunge). Uses the options-object form
 * ({ deletePermanently: true }, current Thunderbird) and falls back to the
 * boolean skipTrash form used by Thunderbird 128.
 *
 * Used only on message copies inside Labels/* folders, where expunging the
 * copy makes Bridge remove the label from the message (UnlabelMessages).
 */
async function deletePermanently(messageIds) {
  try {
    return await browser.messages.delete(messageIds, { deletePermanently: true });
  } catch (err) {
    return browser.messages.delete(messageIds, true);
  }
}

/**
 * Runs a full label→tag sync for one IMAP account.
 *
 * Discovers all folders via `browser.folders.query`, separates them into label folders
 * (direct children of the "Labels" root) and system folders (everything else). If the
 * account has a folder/label selection stored in storage.local, the scan is limited to
 * those folders/labels (empty selection = scan everything). Then:
 *   1. Indexes every system-folder message by Message-ID header.
 *   2. Indexes every label-folder message to determine which labels each message carries.
 *   3. Applies the correct pm_* tags to labeled messages (phase 1).
 *   4. Strips stale pm_* tags from messages that no longer carry any label (phase 2).
 *   5. If the account has reverse sync enabled and a sync-state snapshot exists,
 *      reconciles tags → labels (phase 3): labels are applied via messages.copy into
 *      the Labels/<name> folder and removed by expunging the label-folder copy.
 *
 * Neither Thunderbird tags nor Proton labels carry application timestamps, so when
 * reverse sync is enabled, direction is decided by change detection against the
 * stored per-account snapshot (syncState): per message, if only the tags changed
 * since the last sync the tags win (phase 3), if only the labels changed the labels
 * win (phases 1–2), and if both changed it is a conflict — the tags win. At the end
 * of the run the reconciled state is stored as the new snapshot (capped, see
 * SYNC_STATE_MAX_ENTRIES; without a snapshot the run is forward-only, labels win).
 *
 * Individual folder or message failures are caught and counted rather than aborting the run.
 *
 * @param {string} accountId - ID of the MailAccount to sync.
 * @param {(progress: { status: string }) => void} progressCallback - Receives status strings during the sync.
 * @returns {Promise<{
 *   labelFolders: number,
 *   labelsScanned: number,
 *   foldersScanned: number,
 *   uniqueMessagesIndexed: number,
 *   messagesUpdated: number,
 *   messagesFailed: number,
 *   foldersSkipped: number,
 *   labelsApplied: number,
 *   labelsRemoved: number,
 *   conflicts: number,
 *   reverseFailed: number,
 *   labelsNoFolder: number
 * }>} Counts summarising the completed sync run.
 * @throws {Error} If no "Labels" folder is found for the account.
 */
async function syncAccount(accountId, progressCallback) {
  progressCallback({ status: 'Locating Labels folder…' });

  const allFolders = await browser.folders.query({ accountId });

  // Build a parent→children map for system folder tree traversal.
  const childrenOf = new Map();
  for (const f of allFolders) {
    if (f.parentId) {
      if (!childrenOf.has(f.parentId)) childrenOf.set(f.parentId, []);
      childrenOf.get(f.parentId).push(f);
    }
  }

  const topLevel = allFolders.filter(f => !f.parentId);
  const labelsRoot = findLabelsRoot(topLevel);
  if (!labelsRoot) {
    throw new Error(
      'No "Labels" folder found for this account. ' +
      'Make sure ProtonMail Bridge is connected and the account is fully synced.'
    );
  }

  // Per-account selections from the popup. An empty selection means "no limit":
  // scan everything, exactly as before this feature existed.
  const { selectedFolderIds, selectedLabelNames, reverseEnabled } = await getSelections(accountId);

  // Label folders fetched via getSubFolders because Bridge's virtual Labels folder
  // exposes children with a parentId that doesn't match labelsRoot.id in query results.
  // With an active label selection, non-selected label folders are not scanned at all.
  const allLabelFolders = await browser.folders.getSubFolders(labelsRoot.id);
  const labelFolders = selectedLabelNames.length > 0
    ? allLabelFolders.filter(f => selectedLabelNames.includes(f.name))
    : allLabelFolders;

  // System folders: with an active folder selection, the selected folders act as
  // roots and their subfolders are included (matching the unfiltered tree walk).
  const systemTopLevel = topLevel.filter(f => f.id !== labelsRoot.id);
  let systemFolders;
  if (selectedFolderIds.length > 0) {
    const byId = new Map(allFolders.map(f => [f.id, f]));
    const roots = selectedFolderIds.map(id => byId.get(id)).filter(Boolean);
    if (roots.length > 0) {
      const seen = new Set();
      systemFolders = roots
        .flatMap(root => [root, ...collectDescendants(root, childrenOf)])
        .filter(f => {
          if (seen.has(f.id)) return false;
          seen.add(f.id);
          return true;
        });
    }
  }
  if (!systemFolders) {
    // No selection, or every selected folder no longer exists: scan everything.
    systemFolders = systemTopLevel.flatMap(f => [f, ...collectDescendants(f, childrenOf)]);
  }

  progressCallback({
    status: `Found ${labelFolders.length} label(s), scanning messages…`
  });

  // Fetch system and label folder messages in parallel.
  // Individual folder failures are caught so one bad folder doesn't abort the sync.
  const [systemMsgResults, labelMsgResults] = await Promise.all([
    Promise.all(systemFolders.map(f => listAllMessages(f).catch(() => null))),
    Promise.all(labelFolders.map(f => listAllMessages(f).catch(err => {
      console.warn(`[pm-sync] Failed to read label folder "${f.name}": ${err.message}`);
      return null;
    }))),
  ]);

  const systemMsgArrays = systemMsgResults.map(r => r ?? []);
  const labelMsgArrays = labelMsgResults.map(r => r ?? []);
  const foldersSkipped = systemMsgResults.filter(r => r === null).length
    + labelMsgResults.filter(r => r === null).length;

  // Build systemIndex: headerMessageId → message objects in system folders.
  // msgFolderName records each message's folder name (used to skip Trash/Spam in
  // the reverse phase — Proton/Bridge strip labels there by design).
  const systemIndex = new Map();
  const msgFolderName = new Map();
  for (let i = 0; i < systemFolders.length; i++) {
    for (const msg of systemMsgArrays[i]) {
      msgFolderName.set(msg.id, systemFolders[i].name);
      if (!msg.headerMessageId) continue;
      if (!systemIndex.has(msg.headerMessageId)) systemIndex.set(msg.headerMessageId, []);
      systemIndex.get(msg.headerMessageId).push(msg);
    }
  }

  // Build labelIndex: headerMessageId → Set of label names, and labelCopyIndex:
  // `${lowerLabelName}\0${headerMessageId}` → the message's id inside that label
  // folder (needed to expunge the copy when removing a label in the reverse phase).
  const labelIndex = new Map();
  const labelCopyIndex = new Map();
  for (let i = 0; i < labelFolders.length; i++) {
    for (const msg of labelMsgArrays[i]) {
      if (!msg.headerMessageId) continue;
      labelCopyIndex.set(`${labelFolders[i].name.toLowerCase()}\0${msg.headerMessageId}`, msg.id);
      if (!labelIndex.has(msg.headerMessageId)) labelIndex.set(msg.headerMessageId, new Set());
      labelIndex.get(msg.headerMessageId).add(labelFolders[i].name);
    }
  }

  const totalMsgs = systemMsgArrays.reduce((n, msgs) => n + msgs.length, 0);
  progressCallback({ status: `Scanned ${totalMsgs} messages across ${systemFolders.length} folder(s), applying tags…` });

  // Only create Thunderbird tags for labels that actually appear on at least one
  // message. allPmKeys still covers all known pm_* keys (including previously-deleted
  // labels) so stale tags can be stripped in phase 2.
  const activeLabels = new Set([...labelIndex.values()].flatMap(s => [...s]));
  const { tagKeyMap, allPmKeys } = await buildTagKeyMap(activeLabels);

  // With an active label selection, only pm_* keys belonging to selected labels are
  // "managed" by this run (added/replaced in phase 1, stripped in phase 2). pm_* tags
  // of non-selected labels are preserved. No selection => all pm_* keys are managed.
  // pm_ tags are created with tag name = label name, so the tag list maps key → label.
  const selectedLower = new Set(selectedLabelNames.map(n => n.toLowerCase()));
  const tagList = await tagApi.list();
  const pmKeyToLabelLower = new Map();
  const keyToLabelLower = new Map();
  for (const t of tagList) {
    if (!t.tag) continue;
    keyToLabelLower.set(t.key, t.tag.toLowerCase());
    if (t.key.startsWith('pm_')) pmKeyToLabelLower.set(t.key, t.tag.toLowerCase());
  }
  for (const [labelName, key] of tagKeyMap) {
    keyToLabelLower.set(key, labelName.toLowerCase());
    if (key.startsWith('pm_')) pmKeyToLabelLower.set(key, labelName.toLowerCase());
  }
  const managedPmKeys = selectedLower.size === 0
    ? allPmKeys
    : new Set([...allPmKeys].filter(k => selectedLower.has(pmKeyToLabelLower.get(k))));

  // Labels eligible for the reverse phase: the selection, or all label folders when
  // no selection is stored (consistent with the forward direction).
  const eligibleLabels = selectedLabelNames.length > 0 ? selectedLabelNames : allLabelFolders.map(f => f.name);
  const eligibleLower = new Set(eligibleLabels.map(n => n.toLowerCase()));
  const lowerToActual = new Map(allLabelFolders.map(f => [f.name.toLowerCase(), f.name]));
  const labelFolderByNameLower = new Map(labelFolders.map(f => [f.name.toLowerCase(), f]));

  // Refresh tags via messages.get() — messages.list() does not reliably populate
  // MessageHeader.tags on the first call after extension load in TB 128.
  // Covers phase 1 (labeled messages) and phase 2 candidates (unlabeled messages
  // whose stale data already shows pm_* keys, to confirm before stripping).
  // Requests are batched to avoid flooding the messages API.
  const msgsToRefresh = [];
  for (const msgId of labelIndex.keys()) {
    for (const msg of systemIndex.get(msgId) ?? []) msgsToRefresh.push(msg);
  }
  for (const [msgId, msgs] of systemIndex) {
    if (labelIndex.has(msgId)) continue;
    for (const msg of msgs) {
      if ((msg.tags || []).some(k => managedPmKeys.has(k))) msgsToRefresh.push(msg);
    }
  }
  const freshTags = new Map(); // messageId → tags[]
  for (let i = 0; i < msgsToRefresh.length; i += MSG_REFRESH_BATCH_SIZE) {
    await Promise.all(
      msgsToRefresh.slice(i, i + MSG_REFRESH_BATCH_SIZE).map(msg =>
        browser.messages.get(msg.id)
          .then(full => freshTags.set(msg.id, full.tags || []))
          .catch(() => freshTags.set(msg.id, msg.tags || []))
      )
    );
  }

  // Set of (lowercased) eligible labels derived from a message list's pre-forward tags.
  function tagLabelSet(msgs) {
    const tags = new Set();
    for (const m of msgs) {
      for (const k of (freshTags.get(m.id) ?? m.tags ?? [])) tags.add(k);
    }
    const out = new Set();
    for (const k of tags) {
      const ln = keyToLabelLower.get(k);
      if (ln && eligibleLower.has(ln)) out.add(ln);
    }
    return out;
  }

  // Reverse-sync ownership via change detection against the stored base snapshot
  // (neither tags nor labels carry timestamps, so there is no last-write-wins):
  // per message, tags-changed-only → reverse owns it this run; labels-changed-only →
  // forward owns it; both changed → conflict, tags win. Without a snapshot (first run
  // after enabling, or over the cap) the run is forward-only and just records a base.
  const baseState = reverseEnabled ? await loadSyncState(accountId) : null;
  const reverseOwned = new Set();
  let conflicts = 0;
  if (reverseEnabled && baseState) {
    for (const [msgId, msgs] of systemIndex) {
      const fname = (msgFolderName.get(msgs[0].id) || '').toLowerCase();
      if (TRASH_SPAM.has(fname)) continue;
      const base = new Set((baseState[msgId] || []).map(l => l.toLowerCase()));
      const cur = new Set([...(labelIndex.get(msgId) ?? [])].map(l => l.toLowerCase()));
      const tagChanged = !setsEqual(tagLabelSet(msgs), base);
      const labelChanged = !setsEqual(cur, base);
      if (tagChanged && labelChanged) {
        conflicts++;
        reverseOwned.add(msgId);
      } else if (tagChanged) {
        reverseOwned.add(msgId);
      }
    }
  }

  // Phase 1: messages with labels — replace the managed pm_* tags with exactly the
  // current label set. Non-pm_* tags and pm_* tags of non-selected labels are preserved.
  const phase1Promises = [];
  for (const [msgId, labelNames] of labelIndex) {
    if (reverseOwned.has(msgId)) continue; // tags won this run — the reverse phase owns it
    const systemMsgs = systemIndex.get(msgId);
    if (!systemMsgs) continue;

    const tagKeys = [...labelNames].map(n => tagKeyMap.get(n)).filter(Boolean);

    for (const msg of systemMsgs) {
      const current = freshTags.get(msg.id) ?? [];
      const nonPm = current.filter(k => !managedPmKeys.has(k));
      const desired = [...new Set([...nonPm, ...tagKeys])];
      const currentSet = new Set(current);
      const desiredSet = new Set(desired);
      const changed = desired.some(k => !currentSet.has(k)) || current.some(k => !desiredSet.has(k));
      if (changed) {
        phase1Promises.push(browser.messages.update(msg.id, { tags: desired }));
      }
    }
  }
  if (phase1Promises.length) progressCallback({ status: `Applying tags to ${phase1Promises.length} message(s)…` });
  const phase1Results = await Promise.allSettled(phase1Promises);
  const phase1Failed = phase1Results.filter(r => r.status === 'rejected').length;

  // Phase 2: messages with no (selected) labels — strip any stale managed pm_* tags.
  // pm_* tags of non-selected labels are preserved.
  const phase2Promises = [];
  for (const [msgId, msgs] of systemIndex) {
    if (labelIndex.has(msgId)) continue;
    if (reverseOwned.has(msgId)) continue;
    for (const msg of msgs) {
      const current = freshTags.get(msg.id) ?? msg.tags ?? [];
      if (!current.some(k => managedPmKeys.has(k))) continue;
      phase2Promises.push(browser.messages.update(msg.id, { tags: current.filter(k => !managedPmKeys.has(k)) }));
    }
  }
  if (phase2Promises.length) progressCallback({ status: `Stripping stale tags from ${phase2Promises.length} message(s)…` });
  const phase2Results = await Promise.allSettled(phase2Promises);
  const phase2Failed = phase2Results.filter(r => r.status === 'rejected').length;

  // Phase 3 (reverse sync, opt-in per account): for messages whose tags changed since
  // the base snapshot, make the Proton labels match the tags. Apply = copy the system
  // message into Labels/<name> (Bridge: LabelMessages); remove = expunge the copy
  // inside the label folder (Bridge: UnlabelMessages). Guards: copies only target
  // folders from getSubFolders(labelsRoot.id); deletes only target ids that were
  // listed in those label folders. Trash/Spam messages are skipped (Proton strips
  // labels there by design).
  let labelsApplied = 0;
  let labelsRemoved = 0;
  let reverseFailed = 0;
  let labelsNoFolder = 0;
  if (reverseEnabled && baseState && reverseOwned.size > 0) {
    const applyPromises = [];
    const removePromises = [];
    for (const msgId of reverseOwned) {
      const msgs = systemIndex.get(msgId);
      if (!msgs) continue;
      const fname = (msgFolderName.get(msgs[0].id) || '').toLowerCase();
      if (TRASH_SPAM.has(fname)) continue;
      const desired = tagLabelSet(msgs); // lowercased eligible label names from tags
      const current = new Set([...(labelIndex.get(msgId) ?? [])].map(l => l.toLowerCase()));
      for (const ln of desired) {
        if (current.has(ln)) continue;
        const folder = labelFolderByNameLower.get(ln);
        if (!folder) { labelsNoFolder++; continue; }
        applyPromises.push(browser.messages.copy([msgs[0].id], folder.id));
      }
      for (const ln of current) {
        if (desired.has(ln)) continue;
        const copyId = labelCopyIndex.get(`${ln}\0${msgId}`);
        if (copyId == null) continue;
        removePromises.push(deletePermanently([copyId]));
      }
    }
    if (applyPromises.length) progressCallback({ status: `Applying ${applyPromises.length} label(s) via Bridge…` });
    const applyResults = await Promise.allSettled(applyPromises);
    labelsApplied = applyResults.filter(r => r.status === 'fulfilled').length;
    reverseFailed += applyResults.filter(r => r.status === 'rejected').length;
    if (removePromises.length) progressCallback({ status: `Removing ${removePromises.length} label(s) from Proton…` });
    const removeResults = await Promise.allSettled(removePromises);
    labelsRemoved = removeResults.filter(r => r.status === 'fulfilled').length;
    reverseFailed += removeResults.filter(r => r.status === 'rejected').length;
  }

  // Store the reconciled state as the base for the next run's change detection.
  // Reverse-owned messages snapshot the tag-derived label set (tags won); all others
  // snapshot the current label set (forward won / unchanged).
  if (reverseEnabled) {
    const newState = {};
    for (const [msgId, msgs] of systemIndex) {
      const fname = (msgFolderName.get(msgs[0].id) || '').toLowerCase();
      if (TRASH_SPAM.has(fname)) continue;
      if (reverseOwned.has(msgId)) {
        const s = new Set();
        for (const ln of tagLabelSet(msgs)) s.add(lowerToActual.get(ln) ?? ln);
        newState[msgId] = [...s];
      } else {
        newState[msgId] = [...(labelIndex.get(msgId) ?? [])];
      }
    }
    await saveSyncState(accountId, newState);
  }

  return {
    labelFolders: labelFolders.length,
    labelsScanned: labelFolders.length,
    foldersScanned: systemFolders.length,
    uniqueMessagesIndexed: systemIndex.size,
    messagesUpdated: phase1Promises.length + phase2Promises.length - phase1Failed - phase2Failed,
    messagesFailed: phase1Failed + phase2Failed,
    foldersSkipped,
    labelsApplied,
    labelsRemoved,
    conflicts,
    reverseFailed,
    labelsNoFolder,
  };
}

/**
 * Manages sync state and runs a full sync for the given account.
 * PROGRESS/DONE/ERROR/CANCELLED messages are sent to the popup if it is open;
 * if no popup is listening the sends fail silently via .catch(() => {}).
 * This allows runSync to be called both from the message handler (popup open)
 * and from the startup listener (popup not open).
 *
 * @param {string} accountId - ID of the account to sync.
 */
async function runSync(accountId) {
  if (syncRunning) return;
  syncRunning = true;
  syncCancelled = false;
  browser.storage.local.set({ syncInProgress: true, syncStartedAt: Date.now() });
  try {
    const result = await syncAccount(accountId, (progress) => {
      if (!syncCancelled) browser.runtime.sendMessage({ type: 'PROGRESS', ...progress }).catch(() => {});
    });
    if (!syncCancelled) browser.runtime.sendMessage({ type: 'DONE', result }).catch(() => {});
  } catch (err) {
    if (!syncCancelled) browser.runtime.sendMessage({ type: 'ERROR', message: err.message }).catch(() => {});
  } finally {
    const wasCancelled = syncCancelled;
    syncRunning = false;
    syncCancelled = false;
    browser.storage.local.set({ syncInProgress: false });
    if (wasCancelled) browser.runtime.sendMessage({ type: 'CANCELLED' }).catch(() => {});
  }
}

// Clear any stale syncInProgress flag left over from a previous Thunderbird crash.
// The finally block in runSync normally clears it, but won't run if the process is
// killed before it completes. If autoSyncOnStartup is enabled and a lastAccountId is
// saved, trigger a silent sync after a short delay to allow Bridge IMAP to connect.
browser.runtime.onStartup.addListener(async () => {
  browser.storage.local.set({ syncInProgress: false });

  const { autoSyncOnStartup, lastAccountId } =
    await browser.storage.local.get(['autoSyncOnStartup', 'lastAccountId']);
  if (!autoSyncOnStartup || !lastAccountId) return;

  await new Promise(resolve => setTimeout(resolve, STARTUP_SYNC_DELAY_MS));
  runSync(lastAccountId);
});

browser.runtime.onMessage.addListener(async (msg) => {
  if (msg.type === 'GET_ACCOUNTS') {
    const accounts = await browser.accounts.list();
    return accounts.filter(a => a.type === 'imap').map(a => ({ id: a.id, name: a.name, type: a.type }));
  }

  if (msg.type === 'GET_FOLDERS') {
    const folders = await browser.folders.query({ accountId: msg.accountId });
    const byId = new Map(folders.map(f => [f.id, f]));
    // Full path ("Inbox", "Folders/Work") via the parentId chain, with a cycle guard.
    const pathOf = (f) => {
      const parts = [];
      let cur = f;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        parts.unshift(cur.name);
        cur = cur.parentId ? byId.get(cur.parentId) : null;
      }
      return parts.join('/');
    };
    const topLevel = folders.filter(f => !f.parentId);
    const labelsRoot = findLabelsRoot(topLevel);
    const labelFolders = labelsRoot ? await browser.folders.getSubFolders(labelsRoot.id) : [];
    // The Labels root and its subfolders are label sources, not selectable sync targets.
    const labelIds = new Set(labelFolders.map(f => f.id));
    const systemFolders = folders.filter(f =>
      (!labelsRoot || f.id !== labelsRoot.id) && !labelIds.has(f.id));
    return {
      folders: systemFolders
        .map(f => ({ id: f.id, name: f.name, path: pathOf(f), parentId: f.parentId ?? null }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      labels: labelFolders.map(f => f.name).sort((a, b) => a.localeCompare(b)),
    };
  }

  if (msg.type === 'CANCEL_SYNC') {
    syncCancelled = true;
    return;
  }

  if (msg.type === 'SYNC') {
    runSync(msg.accountId);
  }
});

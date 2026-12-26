/**
 * @file popup.js
 * @description UI controller for the ProtonMail Labels → Tags popup.
 *
 * Runs in the popup page opened by the toolbar button. Communicates with
 * background.js exclusively through `browser.runtime.sendMessage` (outbound)
 * and `browser.runtime.onMessage` (inbound). Persists the last-selected account,
 * the autoSyncOnStartup preference, and the per-account folder/label sync
 * selections in `storage.local`.
 * Sync-in-progress state is owned by background.js; the popup reads it from
 * storage on open to recover correctly after being closed and reopened mid-sync.
 *
 * Folder/label selections: `folderSelection` maps accountId → [folderId, …] and
 * `labelSelection` maps accountId → [labelName, …]. An empty array means
 * "no limit" (sync everything). Checkboxes are rendered from the account's
 * current folders/labels; stale stored entries simply don't match any checkbox.
 * `reverseSyncEnabled` maps accountId → boolean (opt-in tags → labels sync).
 *
 * Message protocol (popup → background)
 * --------------------------------------
 * GET_ACCOUNTS              — request the list of IMAP accounts
 * GET_FOLDERS  { accountId } — request the account's syncable folders and label folders
 * SYNC         { accountId } — start a sync for the given account
 * CANCEL_SYNC               — request cancellation of the running sync
 *
 * Message protocol (background → popup)
 * --------------------------------------
 * PROGRESS  { status }  — human-readable status string during a sync
 * DONE      { result }  — sync completed; result contains counts
 * ERROR     { message } — sync failed; message contains the error text
 * CANCELLED             — background confirmed the sync was cancelled
 */

const accountSelect = document.getElementById('account');
const syncBtn = document.getElementById('syncBtn');
const resetBtn = document.getElementById('resetBtn');
const statusEl = document.getElementById('status');
const autoSyncCheckbox = document.getElementById('autoSyncOnStartup');
const folderListEl = document.getElementById('folderList');
const labelListEl = document.getElementById('labelList');
const foldersAllBtn = document.getElementById('foldersAll');
const foldersNoneBtn = document.getElementById('foldersNone');
const labelsAllBtn = document.getElementById('labelsAll');
const labelsNoneBtn = document.getElementById('labelsNone');
const reverseCheckbox = document.getElementById('reverseSync');

/** A sync started more than this many ms ago is treated as stale/crashed. Must match syncStartedAt written by background.js. */
const SYNC_STALE_MS = 10 * 60 * 1000;

/** How long to wait for a CANCELLED confirmation before force-re-enabling the sync button. */
const CANCEL_FALLBACK_MS = 30_000;

/** Folder/label picker data for the currently selected account. */
let currentFolders = [];
let currentLabels = [];

/**
 * Updates the status area text and toggles the error style.
 *
 * @param {string} text - Message to display.
 * @param {boolean} [isError=false] - When true, applies the `.error` CSS class.
 */
function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.className = isError ? 'error' : '';
}

/**
 * Renders a checkbox list into a container.
 *
 * @param {HTMLElement} container - The checklist container element.
 * @param {Array<{ value: string, text: string }>} items - Checkable entries.
 * @param {Set<string>} selectedValues - Values that should be checked.
 */
function renderChecklist(container, items, selectedValues) {
  container.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'None found';
    container.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = item.value;
    cb.checked = selectedValues.has(item.value);
    cb.addEventListener('change', () => saveSelection(container));
    row.appendChild(cb);
    row.appendChild(document.createTextNode(item.text));
    container.appendChild(row);
  }
}

/**
 * Persists the checked values of a checklist under the current account.
 *
 * @param {HTMLElement} container - folderListEl or labelListEl.
 */
async function saveSelection(container) {
  const accountId = accountSelect.value;
  if (!accountId) return;
  const key = container === folderListEl ? 'folderSelection' : 'labelSelection';
  const values = [...container.querySelectorAll('input:checked')].map(cb => cb.value);
  const data = await browser.storage.local.get([key]);
  const all = data[key] || {};
  all[accountId] = values;
  await browser.storage.local.set({ [key]: all });
}

/**
 * Checks or unchecks every box in a checklist and saves the selection.
 *
 * @param {HTMLElement} container - folderListEl or labelListEl.
 * @param {boolean} checked - Whether to check all boxes.
 */
function setAllChecked(container, checked) {
  container.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = checked; });
  saveSelection(container);
}

/**
 * Loads the folder/label pickers for the currently selected account: fetches the
 * account's folders and label folders from the background and checks the boxes
 * matching the stored per-account selection.
 */
async function loadPickers() {
  const accountId = accountSelect.value;
  if (!accountId) return;
  let data;
  try {
    data = await browser.runtime.sendMessage({ type: 'GET_FOLDERS', accountId });
  } catch (err) {
    setStatus('Failed to load folders: ' + err.message, true);
    return;
  }
  currentFolders = data.folders || [];
  currentLabels = data.labels || [];
  const stored = await browser.storage.local.get(['folderSelection', 'labelSelection', 'reverseSyncEnabled']);
  const folderSel = new Set(((stored.folderSelection || {})[accountId]) || []);
  const labelSel = new Set(((stored.labelSelection || {})[accountId]) || []);
  reverseCheckbox.checked = !!((stored.reverseSyncEnabled || {})[accountId]);
  renderChecklist(
    folderListEl,
    currentFolders.map(f => ({ value: f.id, text: f.path || f.name })),
    folderSel
  );
  renderChecklist(labelListEl, currentLabels.map(n => ({ value: n, text: n })), labelSel);
}

/**
 * Populates the account dropdown and restores UI state on popup open.
 * Sends GET_ACCOUNTS to the background, then reads storage to restore the
 * last-selected account, the pickers, and detect whether a sync is in progress.
 * Syncs older than SYNC_STALE_MS are treated as crashed and reset automatically.
 */
(async () => {
  const accounts = await browser.runtime.sendMessage({ type: 'GET_ACCOUNTS' });
  accountSelect.innerHTML = '';
  if (!accounts.length) {
    accountSelect.innerHTML = '<option value="">No accounts found</option>';
    setStatus('No IMAP accounts found. Make sure ProtonMail Bridge is running and the account is added in Thunderbird.');
    return;
  }
  for (const acc of accounts) {
    const opt = document.createElement('option');
    opt.value = acc.id;
    opt.textContent = `${acc.name} (${acc.type})`;
    accountSelect.appendChild(opt);
  }

  const stored = await browser.storage.local.get([
    'lastAccountId', 'syncInProgress', 'syncStartedAt', 'autoSyncOnStartup',
  ]);
  autoSyncCheckbox.checked = !!stored.autoSyncOnStartup;

  if (stored.lastAccountId) {
    const exists = [...accountSelect.options].some(o => o.value === stored.lastAccountId);
    if (exists) accountSelect.value = stored.lastAccountId;
  }

  await loadPickers();

  const stale = stored.syncInProgress && (Date.now() - (stored.syncStartedAt || 0) > SYNC_STALE_MS);
  if (stored.syncInProgress && !stale) {
    syncBtn.disabled = true;
    resetBtn.style.display = 'block';
    setStatus('Sync in progress…');
  } else {
    if (stale) {
      browser.storage.local.set({ syncInProgress: false });
      setStatus('Previous sync timed out — ready to retry.');
    }
    syncBtn.disabled = false;
  }
})().catch(err => setStatus('Failed to load accounts: ' + err.message, true));

/** Reload the pickers when the user switches account. */
accountSelect.addEventListener('change', () => { loadPickers(); });

foldersAllBtn.addEventListener('click', () => setAllChecked(folderListEl, true));
foldersNoneBtn.addEventListener('click', () => setAllChecked(folderListEl, false));
labelsAllBtn.addEventListener('click', () => setAllChecked(labelListEl, true));
labelsNoneBtn.addEventListener('click', () => setAllChecked(labelListEl, false));

/**
 * Persists the per-account reverse-sync toggle (tags → Proton labels, which writes
 * to Proton via Bridge). Default off, so the extension stays read-only w.r.t.
 * ProtonMail unless explicitly enabled.
 */
reverseCheckbox.addEventListener('change', async () => {
  const accountId = accountSelect.value;
  if (!accountId) return;
  const data = await browser.storage.local.get(['reverseSyncEnabled']);
  const all = data.reverseSyncEnabled || {};
  all[accountId] = reverseCheckbox.checked;
  await browser.storage.local.set({ reverseSyncEnabled: all });
});

/**
 * Sends a CANCEL_SYNC message to the background and shows a "Cancelling…" state.
 * The sync button stays disabled until the background confirms cancellation via a
 * CANCELLED message. A 30-second fallback re-enables the button in case the
 * background crashes before sending CANCELLED.
 */
resetBtn.addEventListener('click', () => {
  browser.runtime.sendMessage({ type: 'CANCEL_SYNC' }).catch(() => {});
  resetBtn.style.display = 'none';
  setStatus('Cancelling…');
  setTimeout(() => {
    if (syncBtn.disabled) {
      syncBtn.disabled = false;
      setStatus('Sync cancelled.');
    }
  }, CANCEL_FALLBACK_MS);
});

autoSyncCheckbox.addEventListener('change', () => {
  browser.storage.local.set({ autoSyncOnStartup: autoSyncCheckbox.checked });
});

/**
 * Sends a SYNC message to the background for the currently selected account
 * and disables the sync button until the background responds.
 * Persists the selected account ID to storage for next-open restoration.
 * The background applies the stored folder/label selections for the account.
 */
syncBtn.addEventListener('click', () => {
  const accountId = accountSelect.value;
  if (!accountId) return;

  browser.storage.local.set({ lastAccountId: accountId });
  syncBtn.disabled = true;
  setStatus('Starting…');

  browser.runtime.sendMessage({ type: 'SYNC', accountId }).catch(err => {
    syncBtn.disabled = false;
    setStatus('Failed to start sync: ' + err.message, true);
  });
});

/**
 * Handles inbound messages from the background script.
 *
 * PROGRESS  — updates the status text with the current phase description.
 * DONE      — shows the sync summary (counts + any warnings) and re-enables the sync button.
 * ERROR     — shows the error message in red and re-enables the sync button.
 * CANCELLED — confirms cancellation and re-enables the sync button.
 *
 * @param {{ type: string, [key: string]: any }} msg - Message sent by the background.
 */
browser.runtime.onMessage.addListener(msg => {
  if (msg.type === 'PROGRESS') {
    setStatus(msg.status);
  } else if (msg.type === 'DONE') {
    resetBtn.style.display = 'none';
    const r = msg.result;
    let summary = `Done!\n` +
      `Folders scanned: ${r.foldersScanned ?? '?'}\n` +
      `Labels scanned: ${r.labelsScanned ?? r.labelFolders}\n` +
      `Messages indexed: ${r.uniqueMessagesIndexed}\n` +
      `Messages updated: ${r.messagesUpdated}`;
    if (r.foldersSkipped > 0) summary += `\nWarning: ${r.foldersSkipped} folder(s) skipped (read error)`;
    if (r.messagesFailed > 0) summary += `\nWarning: ${r.messagesFailed} message update(s) failed`;
    if ((r.labelsApplied || 0) > 0 || (r.labelsRemoved || 0) > 0) {
      summary += `\nLabels applied: ${r.labelsApplied ?? 0}, removed: ${r.labelsRemoved ?? 0}`;
    }
    if ((r.conflicts || 0) > 0) summary += `\nWarning: ${r.conflicts} conflict(s) — Thunderbird tags won`;
    if ((r.reverseFailed || 0) > 0) summary += `\nWarning: ${r.reverseFailed} label operation(s) failed (Bridge reachable?)`;
    if ((r.labelsNoFolder || 0) > 0) summary += `\nWarning: ${r.labelsNoFolder} label(s) skipped (label folder not found locally)`;
    setStatus(summary);
    syncBtn.disabled = false;
  } else if (msg.type === 'ERROR') {
    resetBtn.style.display = 'none';
    setStatus(`Error: ${msg.message}`, true);
    syncBtn.disabled = false;
  } else if (msg.type === 'CANCELLED') {
    syncBtn.disabled = false;
    setStatus('Sync cancelled.');
  }
});

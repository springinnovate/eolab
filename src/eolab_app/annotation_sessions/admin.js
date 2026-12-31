/** Standalone EOLab administration. Habitat owns its own data and actions. */
/** @typedef {{id:string, name:string, joinCode:string, deletedAt:string|null, contributorCount:number, polygonCount:number}} AdminSharedLayer */
/** @typedef {{slug:string, title:string, deletedAt:string|null, hasEditLink:boolean, passwordProtected:boolean, revision:number, editLinkRevision:number}} AdminPublishedMap */
/** @typedef {{id:string, group_name:string|null, ask_enabled:boolean, recipient:string, issued_at:string, expires_at:string|null, revoked_at:string|null, active:boolean}} CatalogKey */
/** @typedef {'keys'|'maps'|'layers'} Inventory */
/** @typedef {{id:string, name:string, subtitle:string, detail:string, note:string, status:string, manage:()=>void}} Entry */
/** @typedef {{active:number, detail:string, entries:Entry[]}} Snapshot */
/** @typedef {{loading:boolean, snapshot?:Snapshot, error?:string, message?:string}} SectionState */

const paths = {
  keys: '/api/admin/catalog-keys',
  maps: '/api/admin/saved-maps',
  layers: '/api/admin/shared-layers',
};
const sections = {
  keys: {
    title: 'Catalog access keys', first: 'Recipient', second: 'Access',
    description: 'Issue a key for a folder group, AskEO or both. Copy the new key before closing the dialog.',
    empty: 'No keys issued.',
  },
  maps: {
    title: 'Published maps', first: 'Map and fixed URL', second: 'Access',
    description: 'Deleting a map disables its link and keeps its shared layers. Deleted maps keep their URLs and count toward capacity. You can restore them at any time.',
    empty: 'No published maps on this site.',
  },
  layers: {
    title: 'Shared layers', first: 'Shared layer', second: 'Contributions',
    description: 'Deleting a layer stops contributor access. Restore brings back the polygons, contributors and join code. Deleted layers count toward capacity. Local copies are unchanged.',
    empty: 'No shared layers on this site.',
  },
};

/** Find a control in the current administration page.
 * @param {string} id Markup ID.
 * @returns {HTMLElement} Page control.
 */
const control = id => document.querySelector('#' + id);

/** Create an element with plain text, including untrusted map and layer names.
 * @param {string} tag HTML element name.
 * @param {string} [text] Visible label.
 * @returns {HTMLElement} Detached element.
 */
function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

/** Add a decorative line icon without requesting external assets.
 * @param {Element} parent Label to illustrate.
 * @param {string} path SVG path in the 24-unit icon grid.
 * @returns {void}
 */
function addIcon(parent, path) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const line = document.createElementNS(ns, 'path');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 24 24');
  line.setAttribute('d', path);
  svg.append(line);
  parent.prepend(svg);
}

const icons = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  storage: 'M3 13 6 4h12l3 9v6H3zM3 13h18M6.5 16h.2M10 16h.2',
  keys: 'M9.5 12.5a6.6 6.6 0 1 1 3 3L10 18H7v3H3v-4ZM16 8h.2',
  habitat: 'M6 18C1 13 4 6 9 5c5-1 9 0 12-3 1 10-1 18-10 18-2 0-4-1-5-2ZM3 22c3-7 7-9 12-13',
  maps: 'm2 5 6.5-2.5 7 2.5L22 2.5V19l-6.5 2.5-7-2.5L2 21.5Zm6.5-2.5V19m7-14v16.5',
  layers: 'm12 2 10 5-10 5L2 7Zm-10 10 10 5 10-5M2 17l10 5 10-5',
};
const links = control('sections').querySelectorAll('a');
const habitatPage = location.pathname === '/admin-eolab/habitat';
/** @type {Inventory|'overview'|'storage'} */
let current = 'overview';
/** @type {Record<Inventory,SectionState>} */
const states = {keys: {loading: false}, maps: {loading: false}, layers: {loading: false}};
/** @type {Inventory[]} */
const inventories = ['keys', 'maps', 'layers'];

/** Read the requested administration section, including Back and Forward navigation.
 * @returns {Inventory|'overview'|'storage'} Section selected by this page's URL.
 */
function requestedSection() {
  return location.hash === '#storage' ? 'storage'
    : inventories.find(name => '#' + name === location.hash) ?? 'overview';
}

/** Show the requested section after the active record dialog has closed.
 * Retire old actions on navigation. Keep a form, pending write or credential with its original list until dismissal.
 * @param {boolean} [focusHeading] Move focus after navigating within this page.
 * @returns {void}
 */
function showSection(focusHeading = false) {
  const requested = requestedSection();
  if (dialog?.open) {
    if (requested !== current && !saving && (!control('record-actions').hidden || !control('confirm').hidden)) {
      dialog.close();
    }
    return;
  }
  current = requested;
  for (const link of links) {
    const selected = habitatPage ? !link.hash : link.hash === '#' + current;
    if (selected) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  }
  if (habitatPage) return;
  const overview = current === 'overview';
  const storage = current === 'storage';
  const heading = control('page-title');
  heading.textContent = overview ? 'Overview' : storage ? 'Local storage' : sections[current].title;
  document.title = heading.textContent + ' · EOLab administration';
  control('inventory').hidden = overview || storage;
  control('local-storage').hidden = !overview && !storage;
  control('overview-panel').hidden = !overview;
  control('issue-key').hidden = current !== 'keys';
  control('refresh').setAttribute('aria-label', 'Refresh ' + heading.textContent);
  if (overview || storage) {
    updateStorageView();
  } else {
    const section = sections[current];
    control('description').textContent = section.description;
    control('item-label').textContent = section.first;
    control('detail-label').textContent = section.second;
  }
  updateStoragePolling();
  render();
  if (focusHeading) heading.focus();
}

/** Bind navigation, visible storage updates and record actions. Habitat loads only navigation here.
 * @returns {void}
 */
function start() {
  control('site').textContent = location.host;
  addIcon(control('site'), 'M3 3h18v7H3zM3 14h18v7H3zM7 6.5h.2M7 17.5h.2');
  for (const link of links) {
    addIcon(link, icons[link.hash.slice(1) || 'habitat']);
  }
  showSection();
  if (habitatPage) return;

  for (const link of control('overview-panel').querySelectorAll('a')) {
    addIcon(link, icons[link.hash.slice(1) || 'habitat']);
  }
  addIcon(control('refresh'), 'M21 10a9.1 9.1 0 0 0-15.5-4.5L3 8m0-5v5h5M3 14a9.1 9.1 0 0 0 15.5 4.5L21 16m0 5v-5h-5');
  window.addEventListener('hashchange', () => showSection(true));
  document.addEventListener('visibilitychange', updateStoragePolling);
  window.addEventListener('pagehide', pauseStorage);
  window.addEventListener('pageshow', event => {
    if (event.persisted) updateStoragePolling();
  });
  control('check-orphans').addEventListener('click', checkOrphans);
  control('orphan-next').addEventListener('click', () => showOrphanPage(orphanOffset + orphanPageSize));
  control('orphan-prev').addEventListener('click', () => showOrphanPage(orphanOffset - orphanPageSize));
  control('review-cleanup').addEventListener('click', () => {
    if (control('cleanup-report').hidden) reviewCleanup(0);
    else closeReview();
  });
  control('cleanup-next').addEventListener('click', () => reviewCleanup(reviewOffset + 50));
  control('cleanup-prev').addEventListener('click', () => reviewCleanup(reviewOffset - 50));
  for (const action of ['enable', 'pause', 'approve']) {
    control(action + '-cleanup').addEventListener('click', () => decideCleanup(action));
  }
  control('toggle-failures').addEventListener('click', () => showFailures(control('failure-row').hidden));
  control('review-failures').addEventListener('click', () => showFailures(true));
  control('refresh').addEventListener('click', refreshSection);
  control('issue-key').addEventListener('click', openKeyForm);
  bindDialog();
  inventories.forEach(name => refresh(name));
}

/** Refresh the visible section and return keyboard focus if disabling Refresh displaced it.
 * @returns {Promise<void>} Settles after the requested reads, including failed reads.
 */
async function refreshSection() {
  const section = current;
  const button = control('refresh');
  const hadFocus = document.activeElement === button;
  if (section === 'overview') {
    await Promise.all([refreshStorage(), ...inventories.map(name => refresh(name))]);
  } else if (section === 'storage') {
    await refreshStorage();
  } else {
    await refresh(section);
  }
  if (hadFocus && current === section && document.activeElement === document.body) button.focus();
}

/** Call an existing admin endpoint using the browser's credentials and same-origin write header.
 * @param {string} path Site-relative admin API URL.
 * @param {string} [method] HTTP method.
 * @param {object} [payload] JSON fields for admin writes.
 * @returns {Promise<AdminSharedLayer[]|AdminPublishedMap[]|CatalogKey[]|CleanupReport|OrphanReport|string[]|{key:CatalogKey,block:string}|{editToken:string}|null>} List, report, one-time credential or empty result.
 * @throws {Error} When the server or connection rejects the request.
 */
async function request(path, method = 'GET', payload) {
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: { 'X-EOLab-Admin': '1', ...(payload && { 'Content-Type': 'application/json' }) },
    body: payload && JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.detail === 'string' ? body.detail : 'Request failed (' + response.status + ').');
  }
  return response.status === 204 ? null : response.json();
}

/** Describe a count without implying zero when a list cannot be read.
 * @param {number} count Number of items.
 * @param {string} noun Singular label with a regular plural.
 * @returns {string} Count with units.
 */
const amount = (count, noun) => count.toLocaleString() + ' ' + noun + (count === 1 ? '' : 's');

/** Show the local deadline and its offset so two occurrences of the same hour are distinct.
 * @param {string|null} expiresAt Absolute expiration of the proposed or issued key.
 * @returns {string} Expiration label for the key form, list or details.
 */
function keyExpiryLabel(expiresAt) {
  if (!expiresAt) return 'No expiration';
  return 'Expires ' + new Date(expiresAt).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
    timeZoneName: 'shortOffset',
  });
}

/** Identify a key by its public ID even when a recipient has identical grants.
 * @param {CatalogKey} key Public metadata from the list or issuance response.
 * @param {string} [displayId] Unique prefix within the inventory, or the full ID at delivery and on a collision.
 * @returns {{reference:string,access:string,expiry:string,description:string}} Row fields and dialog summary without the secret.
 */
function keyDetails(key, displayId = key.id) {
  const reference = 'Key ID ' + displayId.toUpperCase();
  const access = [key.group_name && 'Folder group “' + key.group_name + '”', key.ask_enabled && 'AskEO'].filter(Boolean).join(' and ');
  const expiry = keyExpiryLabel(key.expires_at);
  return {reference, access, expiry, description: [reference, access, expiry].join(' · ')};
}

/** Summarize active and retired permissions without exposing key material.
 * @param {CatalogKey[]} keys Current admin key records.
 * @returns {Snapshot} Counts and rows for the two views of the same list.
 */
function keySnapshot(keys) {
  const active = keys.filter(key => key.active).length;
  const revoked = keys.filter(key => key.revoked_at).length;
  const prefixCounts = new Map();
  for (const {id} of keys) {
    const prefix = id.slice(0, 8);
    prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }
  return {
    active, detail: (keys.length - active - revoked) + ' expired · ' + revoked + ' revoked',
    entries: keys.map(key => {
      const prefix = key.id.slice(0, 8);
      const {reference, access, expiry, description} = keyDetails(key, prefixCounts.get(prefix) === 1 ? prefix : key.id);
      return {
        id: key.id, name: key.recipient, subtitle: reference + ' · ' + expiry, detail: access,
        note: 'Issued ' + new Date(key.issued_at).toLocaleString(),
        status: key.active ? 'Active' : key.revoked_at ? 'Revoked' : 'Expired',
        manage: () => manageKey(key, description),
      };
    }),
  };
}

/** Keep same-titled maps distinguishable by fixed URL and count only active protected maps.
 * @param {AdminPublishedMap[]} maps Published and deleted maps.
 * @returns {Snapshot} Map totals and administration rows.
 */
function mapSnapshot(maps) {
  const live = maps.filter(map => !map.deletedAt);
  return {
    active: live.length,
    detail: live.filter(map => map.passwordProtected).length + ' password-protected · ' + amount(maps.length - live.length, 'deleted map'),
    entries: maps.map(map => {
      const path = '/maps/' + encodeURIComponent(map.slug);
      return {
        id: map.slug, name: map.title, subtitle: path,
        detail: map.deletedAt ? 'Link disabled' : map.passwordProtected ? 'Map password' : 'Anyone with the link',
        note: map.hasEditLink ? 'Private edit link' : 'No private edit link',
        status: map.deletedAt ? 'Deleted' : 'Active',
        manage: () => manageMap(map, path),
      };
    }),
  };
}

/** Total polygons on active layers and retain deleted layers for restoration.
 * @param {AdminSharedLayer[]} layers Shared layers on this site.
 * @returns {Snapshot} Layer totals and rows without visible join codes.
 */
function layerSnapshot(layers) {
  const live = layers.filter(layer => !layer.deletedAt);
  const polygons = live.reduce((sum, layer) => sum + layer.polygonCount, 0);
  return {
    active: live.length,
    detail: amount(polygons, 'polygon') + ' on active layers · ' + amount(layers.length - live.length, 'deleted layer'),
    entries: layers.map(layer => ({
      id: layer.id, name: layer.name, subtitle: layer.id,
      detail: amount(layer.contributorCount, 'contributor'), note: amount(layer.polygonCount, 'polygon'),
      status: layer.deletedAt ? 'Deleted' : 'Active',
      manage: () => manageLayer(layer),
    })),
  };
}

/** Draw one administration row and keep its actions attached to the record, not its list position.
 * @param {Entry} entry Display fields and the corresponding management action.
 * @param {boolean} disabled Whether the record is stale or a refresh is underway.
 * @returns {HTMLTableRowElement} Row ready to insert into the selected section.
 */
function recordRow(entry, disabled) {
  const row = document.createElement('tr');
  const name = element('th', entry.name);
  name.scope = 'row';
  name.append(element('small', entry.subtitle));
  const detail = element('td', entry.detail);
  detail.append(element('small', entry.note));
  const status = element('td');
  const badge = element('span', entry.status);
  badge.className = entry.status === 'Active' ? 'active' : 'inactive';
  status.append(badge);
  const action = element('td');
  const button = element('button', ['Expired', 'Revoked'].includes(entry.status) ? 'Details' : 'Manage');
  button.id = 'manage-' + entry.id;
  button.disabled = disabled;
  button.setAttribute('aria-label', [button.textContent, entry.name, entry.subtitle, entry.note].join(' · '));
  button.addEventListener('click', () => {
    returnFocus = button.id;
    entry.manage();
  });
  action.append(button);
  row.append(name, detail, status, action);
  return row;
}

/** Display the current admin section and keep Refresh tied to its own requests.
 * @returns {void}
 */
function render() {
  if (current === 'storage') {
    control('refresh').disabled = !!storageRead;
    return;
  }
  if (current === 'overview') {
    let loading = false;
    const unavailable = [];
    for (const name of inventories) {
      const {snapshot, error, loading: pending} = states[name];
      loading ||= pending;
      if (error) unavailable.push(sections[name].title);
      const count = control(name + '-count');
      const detail = control(name + '-detail');
      count.textContent = snapshot ? snapshot.active + ' active' : error ? 'Unavailable' : 'Loading…';
      detail.textContent = pending ? 'Refreshing…' : error
        ? (snapshot ? 'Counts may be out of date. ' : '') + 'Open this section to retry.'
        : snapshot?.detail ?? '';
      count.classList.toggle('warning', Boolean(error));
    }
    control('refresh').disabled = loading;
    control('overview-status').textContent = loading ? 'Refreshing overview…'
      : unavailable.length ? 'Couldn’t refresh ' + unavailable.join(', ') + '.' : '';
    return;
  }
  const {snapshot, loading, error, message} = states[current];
  const status = control('list-status');
  status.classList.toggle('warning', Boolean(error));
  status.textContent = loading ? 'Refreshing…' : error || message || (snapshot?.entries.length ? '' : sections[current].empty);
  control('refresh').disabled = loading;
  control('issue-key').disabled = loading;
  control('records').hidden = !snapshot?.entries.length;
  control('rows').replaceChildren(...(snapshot?.entries ?? []).map(entry => recordRow(entry, loading || !!error)));
}

/** Reload a single list. Keep a failed snapshot visible but prevent changes based on stale rows.
 * @param {Inventory} name Section to refresh.
 * @param {string} [message] Result of a completed change, independent of read success.
 * @returns {Promise<void>} Settles after this section's status and counts are current.
 */
async function refresh(name, message = '') {
  const state = states[name];
  if (state.loading) return;
  state.loading = true;
  state.message = message;
  state.error = '';
  if (current === 'overview' || current === name) render();
  try {
    const result = await request(paths[name]);
    state.snapshot = {keys: keySnapshot, maps: mapSnapshot, layers: layerSnapshot}[name](result);
  } catch (error) {
    state.error = [message, error.message, state.snapshot && 'Displayed records may be out of date.', 'Choose Refresh to try again.'].filter(Boolean).join(' ');
  } finally {
    state.loading = false;
    if (current === 'overview' || current === name) render();
  }
}

/** @typedef {{files:number, bytes:number}} TransferTotal */
/** @typedef {{total:number, used:number, free:number, reserve:number}} DiskBytes */
/**
 * @typedef {object} StorageStatus
 * @property {Partial<Record<'ready'|'on_demand'|'pending'|'waiting_for_space'|'copying'|'failed'|'skipped',TransferTotal>>} transfers Current Catalog totals. Empty states are omitted.
 * @property {CleanupStatus} cleanup Current removal proposal and recent activity.
 * @property {DiskBytes|null} disk_bytes Whole filesystem, including other deployments.
 * @property {string|null} last_healthy_scan Time the last successful Catalog scan ended.
 * @property {boolean} resync_requested Whether the worker still needs to pick up a resync.
 * @property {{item_id:string, reason:string}[]} failures Recent Catalog IDs and path-free worker messages.
 */

/** Format a whole-file or filesystem size using decimal units.
 * @param {number} bytes Byte count from the storage snapshot.
 * @returns {string} Localized size with units.
 */
function storageSize(bytes) {
  const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB', 'EB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit++;
  }
  return bytes.toLocaleString(undefined, {maximumFractionDigits: 2}) + ' ' + units[unit];
}

/** Show disk usage and the free space target for new local copies.
 * @param {DiskBytes|null} disk Filesystem statistics, or null when the disk could not be read.
 * @returns {void}
 */
function showDiskUsage(disk) {
  control('disk-usage').hidden = !disk;
  control('disk-unavailable').hidden = !!disk;
  if (!disk) return;
  const used = disk.total ? disk.used / disk.total : 0;
  control('disk-ring').style.setProperty('--used', used * 100 + '%');
  control('disk-percent').textContent = Math.round(used * 100) + '%';
  control('disk-free').textContent = storageSize(disk.free);
  control('disk-used').textContent = storageSize(disk.used) + ' of ' + storageSize(disk.total) + ' used';
  control('disk-reserve').textContent = 'EOLab aims to keep ' + storageSize(disk.reserve) + ' (5%) free.';
}

/** Expand or collapse the path-free list in the Failed row.
 * @param {boolean} expanded Whether to show the most recent failed transfers.
 * @returns {void}
 */
function showFailures(expanded) {
  control('failure-row').hidden = !expanded;
  const toggle = control('toggle-failures');
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.textContent = expanded ? 'Hide details' : 'Show details';
  toggle.setAttribute('aria-label', toggle.textContent + ' for failed transfers');
}

/** Keep the Overview summary and Local storage breakdown on the same snapshot.
 * @returns {void}
 */
function updateStorageView() {
  const overview = current === 'overview';
  control('storage-title').textContent = overview ? 'Local storage' : 'Cache status';
  control('view-storage').hidden = !overview;
  control('review-failures').hidden = !overview || control('toggle-failures').hidden;
  control('scan-summary').hidden = overview;
  control('cleanup').hidden = overview || !cleanup || control('storage-data').hidden;
  control('orphans').hidden = overview || control('storage-data').hidden;
  control('transfers').hidden = overview || control('storage-data').hidden;
}

/** Show all Catalog states but measure progress only for requested local copies.
 * @param {StorageStatus['transfers']} transfers Current file counts and whole-file sizes.
 * @param {string|null} scan Last successful scan, if recorded.
 * @returns {void}
 */
function showTransfers(transfers, scan) {
  let files = 0;
  let bytes = 0;
  for (const state of ['ready', 'on_demand', 'copying', 'pending', 'waiting_for_space', 'failed', 'skipped']) {
    const total = transfers[state] ?? {files: 0, bytes: 0};
    control(state + '-files').textContent = total.files.toLocaleString();
    control(state + '-bytes').textContent = storageSize(total.bytes);
    if (state !== 'skipped' && state !== 'on_demand') {
      files += total.files;
      bytes += total.bytes;
    }
  }
  const ready = transfers.ready ?? {files: 0, bytes: 0};
  const failed = transfers.failed?.files ?? 0;
  const complete = files > 0 && ready.files === files;
  const badge = control('sync-state');
  const label = transfers.copying?.files ? 'Copying' : failed ? 'Needs attention'
    : transfers.waiting_for_space?.files ? 'Waiting for disk space'
    : complete ? 'Complete' : files ? 'Waiting' : '';
  if (badge.textContent !== label) badge.textContent = label;
  badge.className = complete ? 'active' : 'inactive';
  badge.hidden = !files;
  control('sync-totals').hidden = !files;
  control('sync-empty').hidden = !!files;
  control('sync-empty').textContent = transfers.on_demand
    ? 'EOLab copies datasets when you use them, for example by adding a layer to the map.'
    : scan || transfers.skipped ? 'No eligible files in this Catalog.'
      : 'No files queued. Waiting for a successful Catalog scan.';
  if (files) {
    const progress = /** @type {HTMLProgressElement} */ (control('sync-progress'));
    progress.max = bytes || files;
    progress.value = bytes ? ready.bytes : ready.files;
    const percent = complete ? 100 : Math.min(99, Math.round(progress.value / progress.max * 100));
    const sizes = storageSize(ready.bytes) + ' of ' + storageSize(bytes) + ' ready';
    const counts = ready.files.toLocaleString() + ' of ' + amount(files, 'file') + ' ready';
    progress.setAttribute('aria-valuetext', sizes + ', ' + counts);
    control('sync-percent').textContent = percent + '%';
    control('sync-bytes').textContent = sizes;
    control('sync-files').textContent = counts;
    control('sync-remaining').textContent = storageSize(bytes - ready.bytes) + ' remaining';
  }
}

/**
 * @typedef {object} OrphanCopy
 * @property {string} version ID of the local version.
 * @property {string} location Managed path relative to the local storage root.
 * @property {string|null} example Example member filename, when preserved.
 * @property {boolean} other_site Another deployment also claims the copy.
 * @property {number} files Published file count.
 * @property {number} size_bytes File sizes including shared contents.
 * @property {number} exclusive_bytes Estimated bytes held by this copy alone.
 */
/**
 * @typedef {object} OrphanReport
 * @property {string} checked_at Time the saved Catalog was read.
 * @property {string|null} last_scan Last completed Catalog scan.
 * @property {boolean} scan_unfinished A scan is running or did not finish.
 * @property {OrphanCopy[]} copies Verified local versions absent from the saved Catalog.
 * @property {number} unverified Local records omitted because verification failed.
 * @property {number} exclusive_bytes Bytes unique to this list, counting shared files once.
 */
const orphanPageSize = 50;
/** @type {OrphanCopy[]} */
let orphanCopies = [];
let orphanOffset = 0;

/** Show one copy's local identity and storage use without offering a file operation.
 * @param {OrphanCopy} copy Verified local version.
 * @returns {HTMLTableRowElement} Expandable row with a copyable relative location.
 */
function orphanRow(copy) {
  const row = document.createElement('tr');
  const label = element('th');
  label.setAttribute('scope', 'row');
  const details = element('details');
  const summary = element('summary', (copy.example || 'GeoTIFF') + ' · ' + copy.version.slice(0, 10));
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Copy local path';
  button.setAttribute('aria-label', 'Copy local path for ' + summary.textContent);
  const feedback = element('small');
  feedback.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    try {
      await window.navigator.clipboard.writeText(copy.location);
      feedback.textContent = 'Local path copied.';
    } catch {
      feedback.textContent = 'Select the path above and copy it manually.';
    }
  });
  details.append(summary);
  if (!copy.example) details.append(element('small', 'Original filename unavailable'));
  details.append(element('small', 'Path within local storage'), element('code', copy.location), button, feedback);
  label.append(details);
  if (copy.other_site) label.append(element('small', 'Claimed by another site'));
  row.append(label, element('td', copy.files.toLocaleString()),
    element('td', storageSize(copy.size_bytes)), element('td', storageSize(copy.exclusive_bytes)));
  return row;
}

/** Show one page of the same snapshot without repeating the disk check.
 * @param {number} offset Position of the first visible copy.
 * @returns {void}
 */
function showOrphanPage(offset) {
  orphanOffset = offset;
  const page = orphanCopies.slice(offset, offset + orphanPageSize);
  control('orphan-rows').replaceChildren(...page.map(orphanRow));
  control('orphan-table').hidden = !page.length;
  control('orphan-help').hidden = !page.length;
  control('orphan-paging').hidden = orphanCopies.length <= orphanPageSize;
  control('orphan-range').textContent = (offset + 1) + '–' + (offset + page.length) + ' of ' + orphanCopies.length;
  control('orphan-prev').disabled = !offset;
  control('orphan-next').disabled = offset + page.length >= orphanCopies.length;
}

/** Clear the last file list before checking again or losing administrator access.
 * @returns {void}
 */
function clearOrphans() {
  orphanCopies = [];
  showOrphanPage(0);
  for (const id of ['orphan-totals', 'orphan-warning', 'orphan-checked', 'orphan-message']) {
    control(id).textContent = '';
  }
}

/** Compare local files with the saved Catalog only when an administrator asks.
 * @returns {Promise<void>} Settles after displaying the new snapshot or a failure.
 */
async function checkOrphans() {
  const button = control('check-orphans');
  const message = control('orphan-message');
  button.disabled = true;
  clearOrphans();
  message.textContent = 'Checking local copies against the saved Catalog…';
  try {
    const report = /** @type {OrphanReport} */ (await request('/api/admin/local-data/orphans'));
    if (control('storage-data').hidden) return;
    orphanCopies = report.copies;
    const count = orphanCopies.length;
    const files = orphanCopies.reduce((sum, copy) => sum + copy.files, 0);
    const bytes = orphanCopies.reduce((sum, copy) => sum + copy.size_bytes, 0);
    control('orphan-checked').textContent = 'Checked ' + storageTime(report.checked_at);
    const warnings = [];
    if (report.scan_unfinished) warnings.push('The latest Catalog scan is incomplete. Verify NAS access before relying on this list.');
    if (report.unverified) warnings.push(amount(report.unverified, 'local record') +
      ' could not be verified and ' + (report.unverified === 1 ? 'is' : 'are') + ' omitted.');
    control('orphan-warning').textContent = warnings.join(' ');
    control('orphan-totals').textContent = count
      ? (count === 1 ? '1 copy' : count.toLocaleString() + ' copies') + ' · ' + amount(files, 'file') +
        ' · ' + storageSize(bytes) + ' in files · ' + storageSize(report.exclusive_bytes) + ' unique to this list'
      : report.unverified ? 'No verified orphaned copies to show.' : 'No orphaned copies found.';
    showOrphanPage(0);
    message.textContent = report.last_scan ? 'Last completed Catalog scan ' + storageTime(report.last_scan)
      : 'No completed Catalog scan recorded.';
    button.textContent = 'Check again';
  } catch {
    message.textContent = 'Couldn’t list local copies. Check local storage and the Catalog, then try again.';
  } finally {
    button.disabled = false;
  }
}

/** @typedef {{review_id:string, items:{collection:string, item:string, missing:boolean, paths:string[]}[]}} CleanupReport */
/** @typedef {{recorded_at:string, action:string, files:number, size_bytes:number, items:number}} CleanupEvent */
/**
 * @typedef {object} CleanupStatus
 * @property {boolean} enabled Whether the worker may release retired versions.
 * @property {boolean} scanning Whether the last scan still needs to complete.
 * @property {boolean} approved Whether a bulk removal has explicit approval.
 * @property {string|null} review_id Identity of this exact proposal.
 * @property {number} items Catalog entries proposed for removal.
 * @property {number} total All scanner-owned items.
 * @property {number} files Managed files in the proposal.
 * @property {number} size_bytes Estimated reclaimable bytes.
 * @property {number} queued Retirements waiting for the worker.
 * @property {string|null} checked_at Most recent verified scan.
 * @property {string|null} first_missing First matching scan.
 * @property {string|null} reason Current scan or approval restriction.
 * @property {string|null} blocked File removal retry explanation.
 * @property {CleanupEvent[]} history Recent administrator and worker actions.
 */
/** @type {CleanupStatus|null} */
let cleanup = null;
let reviewOffset = 0;
let savingDecision = false;
const cleanupPath = '/api/admin/local-data/cleanup';

/** Display a scan or activity timestamp using the administration page time zone.
 * @param {string} instant Server timestamp.
 * @returns {string} Date and minute in UTC.
 */
function storageTime(instant) {
  return new Date(instant).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

/** Describe an audited decision or its outcome without exposing source locations.
 * @param {CleanupEvent} event Administrator or worker action.
 * @returns {HTMLElement} One activity list entry.
 */
function cleanupEvent(event) {
  const descriptions = {
    enable: 'Enabled automatic cleanup',
    pause: 'Paused cleanup',
    approve: 'Approved removal of ' + amount(event.items, 'Catalog item'),
    retired: 'Removed ' + amount(event.items, 'Catalog item'),
    shared: 'Kept a copy used by another site',
    scope_changed: 'Kept a copy because the source or scan folders changed',
    cancelled: 'Kept a copy because its source or Catalog item returned',
    removed: 'Removed ' + amount(event.files, 'file') + ' and freed ' + storageSize(event.size_bytes),
  };
  return element('li', storageTime(event.recorded_at) + ' · ' + descriptions[event.action]);
}

/** Close the review so stale or partially loaded records cannot be approved.
 * @returns {void}
 */
function closeReview() {
  control('cleanup-report').hidden = true;
  control('cleanup-rows').replaceChildren();
  control('review-cleanup').setAttribute('aria-expanded', 'false');
  control('review-cleanup').textContent = 'Review cleanup';
}

/** Render availability and invalidate a review when the server changes its identity.
 * @param {CleanupStatus|null} status Status from the last successful read, or null on failure.
 * @returns {void}
 */
function showCleanup(status) {
  if (!status || status.scanning || status.review_id !== cleanup?.review_id ||
      status.enabled !== cleanup?.enabled || status.approved !== cleanup?.approved) {
    if (cleanup && !control('cleanup-report').hidden) {
      control('cleanup-message').textContent = 'The report changed. Review the latest scan.';
    }
    closeReview();
  }
  cleanup = status;
  if (!status) return;
  const badge = control('cleanup-mode');
  badge.textContent = status.enabled ? 'Automatic' : 'Report only';
  badge.className = status.enabled ? 'active' : 'inactive';
  control('cleanup-checked').textContent = status.checked_at
    ? 'Source checked ' + storageTime(status.checked_at) : 'Source not checked yet';
  control('cleanup-count').textContent = amount(status.items, 'Catalog item');
  control('cleanup-space').textContent = 'proposed for removal · ' + amount(status.files, 'local file') +
    ' · ' + storageSize(status.size_bytes) + ' recoverable';
  control('cleanup-since').textContent = status.first_missing
    ? 'First matching scan ' + storageTime(status.first_missing) : '';
  const reason = status.reason || (!status.checked_at ? 'Run Scan folders to create the first report.' : '');
  control('cleanup-reason').textContent = [reason, status.queued && status.queued + (status.queued === 1 ? ' copy' : ' copies') +
    ' awaiting cleanup.', status.blocked].filter(Boolean).join(' ');
  control('review-cleanup').disabled = !status.review_id || status.scanning || savingDecision;
  control('pause-cleanup').hidden = !status.enabled;
  control('pause-cleanup').disabled = savingDecision;
  control('cleanup-history').hidden = !status.history.length;
  control('cleanup-events').replaceChildren(...status.history.map(cleanupEvent));
}

/** Fetch one bounded page of the selected report before offering a decision.
 * @param {number} offset First item to show.
 * @returns {Promise<void>} Settles after review or a request to refresh.
 */
async function reviewCleanup(offset) {
  const snapshot = cleanup;
  if (!snapshot?.review_id || snapshot.scanning || savingDecision) return;
  const message = control('cleanup-message');
  closeReview();
  message.textContent = 'Loading cleanup report…';
  control('review-cleanup').disabled = true;
  try {
    const page = await request(cleanupPath + '?offset=' + offset);
    if (!cleanup || cleanup.scanning || page.review_id !== snapshot.review_id ||
        page.review_id !== cleanup.review_id || cleanup.enabled !== snapshot.enabled ||
        cleanup.approved !== snapshot.approved) {
      message.textContent = 'The report changed. Choose Refresh and review the latest scan.';
      return;
    }
    reviewOffset = offset;
    control('cleanup-rows').replaceChildren(...page.items.map(entry => {
      const row = element('tr');
      const item = element('th', entry.item);
      item.setAttribute('scope', 'row');
      item.append(element('small', entry.collection), element('small', entry.missing ? 'Missing source' : 'Replaced item'));
      const paths = element('td', entry.paths.length ? '' : 'No managed copy');
      for (const path of entry.paths) paths.append(element('code', path));
      row.append(item, paths);
      return row;
    }));
    const end = offset + page.items.length;
    control('cleanup-items').hidden = !cleanup.items;
    control('cleanup-paging').hidden = cleanup.items <= 50;
    control('cleanup-range').textContent = (offset + 1) + '–' + end + ' of ' + cleanup.items;
    control('cleanup-prev').disabled = !offset;
    control('cleanup-next').disabled = end >= cleanup.items;
    control('enable-cleanup').hidden = cleanup.enabled;
    const large = cleanup.items * 10 > cleanup.total;
    control('approve-cleanup').hidden = !cleanup.enabled || !large || cleanup.approved;
    control('approve-cleanup').textContent = 'Approve removal of ' + amount(cleanup.items, 'Catalog item');
    control('cleanup-approval').textContent = cleanup.approved ? 'Approved for the next matching scan.'
      : !cleanup.items ? 'No removals proposed.'
      : large && !cleanup.enabled ? 'These removals will still need approval.'
      : large ? 'Approval applies to the entire report.' : '';
    control('cleanup-report').hidden = false;
    control('review-cleanup').setAttribute('aria-expanded', 'true');
    control('review-cleanup').textContent = 'Close report';
    message.textContent = '';
  } catch (error) {
    message.textContent = error.message + ' Choose Refresh to try again.';
  } finally {
    control('review-cleanup').disabled = !cleanup?.review_id || cleanup.scanning || savingDecision;
  }
}

/** Submit an administrator decision and refresh the authoritative storage snapshot.
 * @param {'enable'|'approve'|'pause'} action Decision for the displayed report.
 * @returns {Promise<void>} Settles after refreshing or reporting a rejected decision.
 */
async function decideCleanup(action) {
  if (!cleanup || savingDecision || (action !== 'pause' && control('cleanup-report').hidden)) return;
  savingDecision = true;
  const message = control('cleanup-message');
  closeReview();
  showCleanup(cleanup);
  message.textContent = 'Saving cleanup settings…';
  try {
    await request(cleanupPath, 'POST', {action, review_id: cleanup.review_id});
    message.textContent = action === 'pause' ? 'Cleanup paused.' : 'Saved. Scan folders again to verify removals.';
  } catch (error) {
    message.textContent = error.message;
  } finally {
    savingDecision = false;
    pauseStorage();
    updateStoragePolling();
  }
}

/** Show this site's queue, low disk warnings, last scan and recent failures.
 * @param {StorageStatus} status Current deployment's protected snapshot.
 * @returns {void}
 */
function showStorage(status) {
  const {transfers, disk_bytes: disk, failures, last_healthy_scan: scan} = status;
  showTransfers(transfers, scan);
  showCleanup(status.cleanup);
  showDiskUsage(disk);
  control('last-scan').textContent = scan
    ? storageTime(scan) : 'None recorded';
  control('resync').textContent = status.resync_requested ? 'Resync queued' : 'No resync queued';

  const failed = transfers.failed?.files ?? 0;
  const waiting = transfers.waiting_for_space?.files ?? 0;
  const lowSpace = disk && disk.free <= disk.reserve;
  const warnings = [];
  if (disk?.free === 0) warnings.push('The disk is full.');
  else if (lowSpace) warnings.push('5% or less of the disk is free.');
  if (waiting) warnings.push(amount(waiting, 'file') + ' waiting for disk space.');
  if (waiting || lowSpace) warnings.push('Free up space for local copies.');
  if (waiting) warnings.push('EOLab checks again after five minutes.');
  if (failed) warnings.push(amount(failed, 'file') + ' failed to copy.');
  if (failures.some(failure => failure.reason === 'Scan source unavailable')) {
    warnings.push('EOLab couldn’t reach the NAS during a copy. Check the NAS mount and scan check file.');
  }
  control('storage-alert').hidden = !warnings.length;
  const warning = control('storage-warning');
  const notice = warnings.join(' ');
  if (warning.textContent !== notice) warning.textContent = notice;
  control('failures').replaceChildren(...failures.map(({item_id, reason}) => {
    const row = element('li');
    row.append(element('code', item_id), element('span', reason));
    return row;
  }));
  control('toggle-failures').hidden = !failures.length;
  showFailures(failures.length > 0 && !control('failure-row').hidden);
  control('storage-data').hidden = false;
  control('storage-updated').textContent = 'Updated ' + new Date().toISOString().slice(11, 19) + ' UTC';
}

/** @type {number|undefined} */
let storageTimer;
/** @type {AbortController|null} */
let storageRead = null;

/** Pause status sampling when the page or both storage views are hidden.
 * @returns {void}
 */
function pauseStorage() {
  clearTimeout(storageTimer);
  storageTimer = undefined;
  storageRead?.abort();
  storageRead = null;
}

/** Share one request and one refresh timer between Overview and Local storage.
 * @returns {void}
 */
function updateStoragePolling() {
  if (document.hidden || control('local-storage').hidden) pauseStorage();
  else if (storageTimer === undefined) refreshStorage();
}

/** Read the optional protected status route. Only retry after the previous read finishes.
 * @returns {Promise<void>} Settles after displaying the snapshot or a safe error message.
 */
async function refreshStorage() {
  if (storageRead) return;
  clearTimeout(storageTimer);
  const read = new AbortController();
  storageRead = read;
  const message = control('storage-status');
  const data = control('storage-data');
  if (storageTimer === undefined) {
    control('sync-state').hidden = true;
    message.textContent = data.hidden ? 'Checking local storage…' : 'Updating the last storage reading…';
  }
  control('local-storage').setAttribute('aria-busy', 'true');
  if (current === 'storage') control('refresh').disabled = true;
  let retry = true;
  try {
    const response = await fetch('/api/admin/local-data', {
      method: 'GET', credentials: 'same-origin', cache: 'no-store',
      signal: AbortSignal.any([read.signal, AbortSignal.timeout(15000)]),
    });
    if (read.signal.aborted) return;
    if ([401, 403, 404].includes(response.status)) {
      // The app only registers the status route when local storage is configured.
      const disabled = response.status === 404;
      retry = false;
      showCleanup(null);
      clearOrphans();
      data.hidden = true;
      control('sync-state').hidden = true;
      control('storage-updated').textContent = '';
      message.classList.toggle('warning', !disabled);
      message.textContent = disabled ? 'Local storage is off. This site reads Catalog files from the NAS.'
        : 'Sign in as an administrator and choose Refresh to view local storage.';
      return;
    }
    if (!response.ok) throw new Error();
    const status = await response.json();
    if (read.signal.aborted) return;
    showStorage(status);
    message.classList.remove('warning');
    message.textContent = '';
  } catch {
    if (read.signal.aborted) return;
    control('sync-state').hidden = true;
    showCleanup(null);
    message.classList.add('warning');
    message.textContent = 'Couldn’t refresh local storage. ' +
      (data.hidden ? '' : 'Figures may be out of date. ') + 'Choose Refresh to try again.';
  } finally {
    if (!read.signal.aborted) {
      storageRead = null;
      control('local-storage').setAttribute('aria-busy', 'false');
      if (current === 'storage') control('refresh').disabled = false;
      updateStorageView();
      if (retry) storageTimer = setTimeout(refreshStorage, 30000);
    }
  }
}

// The native dialog owns the lifetime of the selected record, form and any one-time value.
const dialog = habitatPage ? null : control('management');
let returnFocus = '';
let saving = false;

/** Clear private inputs and handlers, including when the browser restores the page from history.
 * @returns {void}
 */
function clearDialog() {
  control('catalog-key-issue').reset();
  control('map-password').reset();
  control('map-password').onsubmit = null;
  control('credential-value').value = '';
  control('record-actions').replaceChildren();
  control('key-group').replaceChildren();
  control('confirm').onclick = null;
  control('dialog-status').textContent = '';
  setPasswordVisible(false);
}

/** Return focus to the same record after its row has been replaced, or to Refresh if removed.
 * @returns {void}
 */
function focusRecord() {
  const target = document.getElementById(returnFocus);
  (target && !target.disabled && !target.hidden ? target : control('refresh')).focus();
}

/** Show one step of the selected record's workflow in the existing modal.
 * @param {string} title Task or record name.
 * @param {string} description Scope and consequences for this record.
 * @param {string} [panel] ID of the active controls.
 * @returns {void}
 */
function showDialog(title, description, panel = 'record-actions') {
  control('dialog-title').textContent = title;
  control('dialog-description').textContent = description;
  control('dialog-status').textContent = '';
  control('dismiss').textContent = ['record-actions', 'credential'].includes(panel) ? 'Close' : 'Cancel';
  for (const id of ['catalog-key-issue', 'map-password', 'record-actions', 'credential', 'confirm']) {
    control(id).hidden = id !== panel;
  }
  if (!dialog.open) dialog.showModal();
  control('dismiss').focus();
}

/** Add a named management action to the current record.
 * @param {string} label Button label.
 * @param {()=>void} callback Open the form, confirmation or one-time credential.
 * @param {boolean} [destructive] Whether the action removes access.
 * @returns {void}
 */
function action(label, callback, destructive = false) {
  const button = element('button', label);
  button.classList.toggle('danger', destructive);
  button.addEventListener('click', callback);
  control('record-actions').append(button);
}

/** Confirm an access change with Cancel focused and Escape available.
 * @param {string} label Operation and target.
 * @param {string} warning Effect on the selected record and its users.
 * @param {()=>void} proceed Submit this change once.
 * @param {boolean} [destructive] Whether the action removes access.
 * @returns {void}
 */
function confirmChange(label, warning, proceed, destructive = true) {
  const confirm = control('confirm');
  confirm.textContent = label;
  confirm.className = destructive ? 'danger' : 'primary';
  confirm.onclick = proceed;
  showDialog(label + '?', warning, 'confirm');
}

/** Display a value for private delivery until the administrator closes the dialog.
 * @param {'Access key'|'Join code'|'Private edit link'} label Credential type.
 * @param {string} description Who may receive the value and what it grants.
 * @param {string} value Fresh key, private edit link or selected layer's join code.
 * @returns {void}
 */
function showCredential(label, description, value) {
  showDialog(label, description, 'credential');
  control('credential-name').textContent = label;
  control('copy-value').textContent = label === 'Access key' ? 'Copy key' : 'Copy ' + label.toLowerCase();
  const field = control('credential-value');
  field.rows = label === 'Access key' ? 6 : 2;
  field.value = value;
  field.focus();
  field.select();
}

/** Copy the visible credential, selecting it for manual copying if clipboard access fails.
 * @returns {Promise<void>} Shows feedback only while this value is still displayed.
 */
async function copyCredential() {
  const field = control('credential-value');
  const value = field.value;
  try {
    await navigator.clipboard.writeText(value);
    if (field.value === value) control('dialog-status').textContent = 'Copied.';
  } catch {
    if (field.value !== value) return;
    field.focus();
    field.select();
    control('dialog-status').textContent = 'Copy the selected text.';
  }
}

/** Prevent a second submission or dismissal while awaiting a change, including one-time secrets.
 * @param {boolean} busy Whether a write is in flight.
 * @returns {void}
 */
function setSaving(busy) {
  saving = busy;
  for (const id of ['key-fields', 'password-fields', 'confirm', 'dismiss']) {
    control(id).disabled = busy;
  }
  control('record-actions').inert = busy;
}

/** Send one confirmed change, then refresh only its own list. Never retry a write automatically.
 * @param {Inventory} name Affected section.
 * @param {string} url Admin URL for the selected record.
 * @param {'POST'|'DELETE'} method Write method.
 * @param {string} message Success message for the list.
 * @param {object} [payload] New key options or password and map revision.
 * @param {(result:object)=>void} [reveal] Show a one-time value immediately when issued.
 * @returns {Promise<void>} A failed write leaves the dialog open with the server error.
 */
async function change(name, url, method, message, payload, reveal) {
  if (saving) return;
  setSaving(true);
  control('dialog-status').textContent = 'Saving…';
  try {
    const result = await request(url, method, payload);
    if (reveal) reveal(result);
    else dialog.close();
    const reloaded = refresh(name, message);
    setSaving(false);
    await reloaded;
    if (!dialog.open && current === name && document.activeElement === document.body) focusRecord();
  } catch (error) {
    setSaving(false);
    control('dialog-status').textContent = error.message;
    if (!control('map-password').hidden) control('new-map-password').focus();
    else control('dismiss').focus();
  }
}

/** Offer a reversible delete or restore with the correct consequences for the record type.
 * @param {'maps'|'layers'} name Affected list.
 * @param {string} url Selected record's admin URL.
 * @param {string} label Name and stable identifier.
 * @param {boolean} deleted Whether the only available change is restoration.
 * @param {string} [versions] Query string with the map and private link revisions reviewed.
 * @returns {void}
 */
function deletionAction(name, url, label, deleted, versions = '') {
  const subject = name === 'maps' ? 'map' : 'layer';
  const operation = (deleted ? 'Restore ' : 'Delete ') + subject;
  const impact = name === 'maps'
    ? (deleted ? 'The same map link will work again.' : 'The published link will stop working. Shared layers and polygons are unchanged.')
    : (deleted ? 'Contributors will regain access with the same join code.' : 'Contributors will lose access. Local copies are unchanged.');
  action(operation, () => confirmChange(operation, label + '. ' + impact, () => {
    const message = deleted ? 'Restored ' + label + '.' : 'Deleted ' + label + '. Choose Manage to restore it.';
    change(name, (deleted ? url + '/restore' : url) + versions, deleted ? 'POST' : 'DELETE', message);
  }, !deleted), !deleted);
}

/** Show retained contributions and the selected layer's join code only in its management dialog.
 * @param {AdminSharedLayer} layer Selected shared layer.
 * @returns {void}
 */
function manageLayer(layer) {
  const label = layer.name + ' (' + layer.id + ')';
  const status = layer.deletedAt ? 'Deleted ' + new Date(layer.deletedAt).toLocaleString() : 'Active';
  showDialog(layer.name, [layer.id, status, amount(layer.contributorCount, 'contributor'), amount(layer.polygonCount, 'polygon')].join(' · '));
  action('View join code', () => showCredential('Join code', layer.deletedAt
    ? 'This code will work again when you restore ' + label + '.'
    : 'People with this code can join ' + label + ' to contribute polygons.', layer.joinCode));
  deletionAction('layers', paths.layers + '/' + layer.id, label, Boolean(layer.deletedAt));
}

/** Manage one fixed map URL without granting edit or reset actions to ineligible records.
 * @param {AdminPublishedMap} map Selected map and the map and link revisions shown in the list.
 * @param {string} path Published map path.
 * @returns {void}
 */
function manageMap(map, path) {
  const slug = encodeURIComponent(map.slug);
  const url = paths.maps + '/' + slug;
  const versions = '?revision=' + map.revision + '&editLinkRevision=' + map.editLinkRevision;
  const editLinkUrl = url + '/edit-link' + versions;
  const label = map.title + ' (' + path + ')';
  const status = map.deletedAt ? 'Deleted ' + new Date(map.deletedAt).toLocaleString() : 'Active';
  showDialog(map.title, path + ' · ' + status + (map.passwordProtected ? ' · Map password' : ''));
  if (!map.deletedAt) {
    for (const [text, href] of [['Open map', path], ['Edit map', '/admin-eolab/maps/' + slug + '/edit']]) {
      const link = element('a', text);
      link.href = href;
      control('record-actions').append(link);
    }
    const issue = () => change('maps', editLinkUrl, 'POST', 'Created a private edit link for ' + label + '.', undefined, result => {
      const link = new URL(path + '/edit#' + result.editToken, location.origin).href;
      showCredential('Private edit link', 'Share this link privately. Anyone with it can edit or delete ' + label + '.', link);
    });
    if (map.hasEditLink) {
      action('Replace private edit link', () => confirmChange('Replace private edit link',
        'The current edit link for ' + label + ' will stop working.', issue));
    } else {
      action('Create private edit link', issue);
    }
  }
  if (map.hasEditLink) {
    action('Revoke private edit link', () => confirmChange('Revoke private edit link',
      'The current edit link for ' + label + ' will stop working.',
      () => change('maps', editLinkUrl, 'DELETE', 'Revoked the private edit link for ' + label + '.')));
  }
  if (!map.deletedAt && map.passwordProtected) {
    action('Reset map password', () => openPasswordForm(map, path));
  }
  deletionAction('maps', url, label, Boolean(map.deletedAt), versions);
}

/** Reveal or mask only the new password in this reset form.
 * @param {boolean} visible Whether to show the typed characters.
 * @returns {void}
 */
function setPasswordVisible(visible) {
  control('new-map-password').type = visible ? 'text' : 'password';
  control('toggle-map-password').textContent = visible ? 'Hide password' : 'Show password';
}

/** Reset the visitor password only for the map revision the administrator inspected.
 * @param {AdminPublishedMap} map Active password-protected map.
 * @param {string} path Fixed map path for distinguishing duplicate names.
 * @returns {void}
 */
function openPasswordForm(map, path) {
  showDialog('Reset map password for “' + map.title + '”',
    path + ' · The current password will stop working. Visitors will need the new password, even if they already have the map open.', 'map-password');
  const input = control('new-map-password');
  input.focus();
  control('map-password').onsubmit = event => {
    event.preventDefault();
    setPasswordVisible(false);
    change('maps', paths.maps + '/' + encodeURIComponent(map.slug) + '/password', 'POST',
      'Password reset for ' + path + '.', {revision: map.revision, password: input.value});
  };
}

/** Show the new key once alongside the recipient and permissions actually issued.
 * @param {{key:CatalogKey,block:string}} result Admin issuance or replacement response.
 * @returns {void}
 */
function revealKey(result) {
  const details = keyDetails(result.key);
  showCredential('Access key', result.key.recipient + ' · ' + details.description +
    '. Copy this key now and send it privately to the recipient. It is shown once.', result.block);
}

/** Identify the selected key and confirm how replacement or revocation affects its users.
 * @param {CatalogKey} key Selected recipient's key.
 * @param {string} description Public key ID, access and expiration shown in the inventory.
 * @returns {void}
 */
function manageKey(key, description) {
  showDialog(key.recipient, [description, 'Issued ' + new Date(key.issued_at).toLocaleString(),
    key.revoked_at && 'Revoked ' + new Date(key.revoked_at).toLocaleString()].filter(Boolean).join(' · '));
  if (!key.active) return;
  const url = paths.keys + '/' + key.id;
  const warning = key.recipient + ' · ' + description + '. This key will stop working in every browser.';
  action('Replace key', () => confirmChange('Replace key', warning + ' The new key keeps the same access and expiration.',
    () => change('keys', url + '/replace', 'POST', 'Replaced the key for ' + key.recipient + '.', undefined, revealKey)));
  action('Revoke key', () => confirmChange('Revoke key', warning,
    () => change('keys', url, 'DELETE', 'Revoked the key for ' + key.recipient + '.')), true);
}

/** Load the scanned folder groups only when issuing a key. An old response cannot change a reopened form.
 * @returns {Promise<void>} Displays a group lookup failure inside the dialog.
 */
async function openKeyForm() {
  returnFocus = 'issue-key';
  showDialog('Issue access key', 'Choose a folder group, allow AskEO or select both.', 'catalog-key-issue');
  previewKeyExpiry();
  const group = control('key-group');
  const loading = element('option', 'Loading folder groups…');
  group.replaceChildren(loading);
  control('key-fields').disabled = true;
  try {
    const groups = await request(paths.keys + '/groups');
    if (group.firstElementChild !== loading) return;
    group.replaceChildren(...['', ...groups].map(name => {
      const option = element('option', name || 'No folders');
      option.value = name;
      return option;
    }));
    control('key-fields').disabled = false;
    control('key-recipient').focus();
  } catch (error) {
    if (group.firstElementChild === loading) {
      control('dialog-status').textContent = error.message + ' Close and choose Issue key to retry.';
    }
  }
}

/** Preview the exact deadline and reject a local time skipped by a clock change.
 * @returns {string|null|undefined} UTC deadline, null for no expiration, or undefined for an invalid time.
 */
function previewKeyExpiry() {
  const input = control('key-expiry');
  const preview = control('key-expiry-preview');
  input.removeAttribute('aria-invalid');
  if (!input.value) {
    preview.textContent = '';
    return null;
  }
  const deadline = new Date(input.value);
  // Date advances skipped times. The native field still holds the original wall-clock value.
  if (deadline.getTime() - deadline.getTimezoneOffset() * 60000 !== input.valueAsNumber) {
    preview.textContent = 'This local time doesn’t exist. Choose another time.';
    input.setAttribute('aria-invalid', 'true');
    return undefined;
  }
  const expiresAt = deadline.toISOString();
  preview.textContent = keyExpiryLabel(expiresAt);
  return expiresAt;
}

/** Submit the selected grant only when the displayed local deadline is valid.
 * @param {SubmitEvent} event Native key form submission.
 * @returns {void}
 */
function issueKey(event) {
  event.preventDefault();
  const group = control('key-group').value;
  const ask = control('key-ask').checked;
  const expiresAt = previewKeyExpiry();
  if (expiresAt === undefined) {
    control('key-expiry').focus();
    return;
  }
  if (!group && !ask) {
    control('dialog-status').textContent = 'Choose a folder group or allow AskEO.';
    return;
  }
  const recipient = control('key-recipient').value;
  change('keys', paths.keys, 'POST', 'Issued a key for ' + recipient + '.', {
    recipient, group_name: group || null, ask_enabled: ask, expires_at: expiresAt,
  }, revealKey);
}

/** Bind native dialog cancellation, clipboard, visibility and one-time value cleanup.
 * @returns {void}
 */
function bindDialog() {
  control('dismiss').addEventListener('click', () => dialog.close());
  control('toggle-map-password').addEventListener('click', () => setPasswordVisible(control('new-map-password').type === 'password'));
  control('copy-value').addEventListener('click', copyCredential);
  control('key-expiry').addEventListener('input', previewKeyExpiry);
  control('catalog-key-issue').addEventListener('submit', issueKey);
  dialog.addEventListener('cancel', event => {
    if (saving) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    clearDialog();
    if (requestedSection() !== current) showSection(true);
    else focusRecord();
  });
  window.addEventListener('pagehide', () => {
    if (dialog.open) dialog.close();
    clearDialog();
  });
}

start();

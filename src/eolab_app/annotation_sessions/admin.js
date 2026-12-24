/** Standalone EOLab administration. Habitat owns its own data and actions. */
/** @typedef {{id:string, name:string, joinCode:string, deletedAt:string|null, contributorCount:number, polygonCount:number}} AdminSharedLayer */
/** @typedef {{slug:string, title:string, deletedAt:string|null, hasEditLink:boolean, passwordProtected:boolean, revision:number}} AdminPublishedMap */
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
  keys: 'M9.5 12.5a6.6 6.6 0 1 1 3 3L10 18H7v3H3v-4ZM16 8h.2',
  habitat: 'M6 18C1 13 4 6 9 5c5-1 9 0 12-3 1 10-1 18-10 18-2 0-4-1-5-2ZM3 22c3-7 7-9 12-13',
  maps: 'm2 5 6.5-2.5 7 2.5L22 2.5V19l-6.5 2.5-7-2.5L2 21.5Zm6.5-2.5V19m7-14v16.5',
  layers: 'm12 2 10 5-10 5L2 7Zm-10 10 10 5 10-5M2 17l10 5 10-5',
};
const links = control('sections').querySelectorAll('a');
const habitatPage = location.pathname === '/admin-eolab/habitat';
/** @type {Inventory|'overview'} */
let current = 'overview';
/** @type {Record<Inventory,SectionState>} */
const states = {keys: {loading: false}, maps: {loading: false}, layers: {loading: false}};
/** @type {Inventory[]} */
const inventories = ['keys', 'maps', 'layers'];

/** Highlight the current section and display its existing records without reloading.
 * @param {boolean} [focusHeading] Move focus after navigating within this page.
 * @returns {void}
 */
function showSection(focusHeading = false) {
  current = inventories.find(name => '#' + name === location.hash) ?? 'overview';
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
  const heading = control('page-title');
  heading.textContent = overview ? 'Overview' : sections[current].title;
  document.title = heading.textContent + ' · EOLab administration';
  control('inventory').hidden = overview;
  control('overview-panel').hidden = !overview;
  control('issue-key').hidden = current !== 'keys';
  control('refresh').setAttribute('aria-label', 'Refresh ' + heading.textContent);
  if (!overview) {
    const section = sections[current];
    control('description').textContent = section.description;
    control('item-label').textContent = section.first;
    control('detail-label').textContent = section.second;
  }
  render();
  if (focusHeading) heading.focus();
}

/** Connect the two admin entries without starting the map or loading other lists on Habitat.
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
  control('refresh').addEventListener('click', () => {
    if (current === 'overview') inventories.forEach(name => refresh(name));
    else refresh(current);
  });
  control('issue-key').addEventListener('click', openKeyForm);
  bindDialog();
  inventories.forEach(name => refresh(name));
}

/** Call an existing admin endpoint using the browser's credentials and same-origin write header.
 * @param {string} path Site-relative admin API URL.
 * @param {string} [method] HTTP method.
 * @param {object} [payload] JSON fields for key issuance or password reset.
 * @returns {Promise<AdminSharedLayer[]|AdminPublishedMap[]|CatalogKey[]|string[]|{block:string}|{editToken:string}|null>} List, one-time credential or empty result.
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

/** Summarize active and retired permissions without exposing key material.
 * @param {CatalogKey[]} keys Current admin key records.
 * @returns {Snapshot} Counts and rows for the two views of the same list.
 */
function keySnapshot(keys) {
  const active = keys.filter(key => key.active).length;
  const revoked = keys.filter(key => key.revoked_at).length;
  return {
    active, detail: (keys.length - active - revoked) + ' expired · ' + revoked + ' revoked',
    entries: keys.map(key => {
      const access = [key.group_name, key.ask_enabled && 'AskEO'].filter(Boolean).join(' and ');
      const expiry = key.expires_at ? 'Expires ' + new Date(key.expires_at).toLocaleString() : 'No expiration';
      return {
        id: key.id, name: key.recipient, subtitle: expiry, detail: access,
        note: 'Issued ' + new Date(key.issued_at).toLocaleString(),
        status: key.active ? 'Active' : key.revoked_at ? 'Revoked' : 'Expired',
        manage: () => manageKey(key, access),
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

/** Display the selected list or overview from the same independently refreshed snapshots.
 * @returns {void}
 */
function render() {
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
 * @returns {void}
 */
function deletionAction(name, url, label, deleted) {
  const subject = name === 'maps' ? 'map' : 'layer';
  const operation = (deleted ? 'Restore ' : 'Delete ') + subject;
  const impact = name === 'maps'
    ? (deleted ? 'The same map link will work again.' : 'The published link will stop working. Shared layers and polygons are unchanged.')
    : (deleted ? 'Contributors will regain access with the same join code.' : 'Contributors will lose access. Local copies are unchanged.');
  action(operation, () => confirmChange(operation, label + '. ' + impact, () => {
    const message = deleted ? 'Restored ' + label + '.' : 'Deleted ' + label + '. Choose Manage to restore it.';
    change(name, deleted ? url + '/restore' : url, deleted ? 'POST' : 'DELETE', message);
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
 * @param {AdminPublishedMap} map Selected map and current revision.
 * @param {string} path Published map path.
 * @returns {void}
 */
function manageMap(map, path) {
  const slug = encodeURIComponent(map.slug);
  const url = paths.maps + '/' + slug;
  const label = map.title + ' (' + path + ')';
  const status = map.deletedAt ? 'Deleted ' + new Date(map.deletedAt).toLocaleString() : 'Active';
  showDialog(map.title, path + ' · ' + status + (map.passwordProtected ? ' · Map password' : ''));
  if (!map.deletedAt) {
    for (const [text, href] of [['Open map', path], ['Edit map', '/admin-eolab/maps/' + slug + '/edit']]) {
      const link = element('a', text);
      link.href = href;
      control('record-actions').append(link);
    }
    const issue = () => change('maps', url + '/edit-link', 'POST', 'Created a private edit link for ' + label + '.', undefined, result => {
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
      () => change('maps', url + '/edit-link', 'DELETE', 'Revoked the private edit link for ' + label + '.')));
  }
  if (!map.deletedAt && map.passwordProtected) {
    action('Reset map password', () => openPasswordForm(map, path));
  }
  deletionAction('maps', url, label, Boolean(map.deletedAt));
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

/** Show a newly issued key once, without copying it into the list or browser storage.
 * @param {{block:string}} result Admin key issuance response.
 * @returns {void}
 */
function revealKey(result) {
  showCredential('Access key', 'Copy this key now and send it privately to the recipient. It is shown once.', result.block);
}

/** Offer replacement and revocation only for active grants.
 * @param {CatalogKey} key Selected recipient's key.
 * @param {string} access Granted folder group and AskEO access.
 * @returns {void}
 */
function manageKey(key, access) {
  const label = key.recipient + ' · ' + access + ' · Issued ' + new Date(key.issued_at).toLocaleString();
  showDialog(key.recipient, [access, 'Issued ' + new Date(key.issued_at).toLocaleString(),
    key.expires_at && 'Expires ' + new Date(key.expires_at).toLocaleString(),
    key.revoked_at && 'Revoked ' + new Date(key.revoked_at).toLocaleString()].filter(Boolean).join(' · '));
  if (!key.active) return;
  const url = paths.keys + '/' + key.id;
  const warning = label + '. Access from this key will end.';
  action('Replace key', () => confirmChange('Replace key', warning,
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

/** Submit the selected grant with a local expiration converted to an absolute time.
 * @param {SubmitEvent} event Native key form submission.
 * @returns {void}
 */
function issueKey(event) {
  event.preventDefault();
  const group = control('key-group').value;
  const ask = control('key-ask').checked;
  const expires = control('key-expiry').value;
  if (!group && !ask) {
    control('dialog-status').textContent = 'Choose a folder group or allow AskEO.';
    return;
  }
  const recipient = control('key-recipient').value;
  change('keys', paths.keys, 'POST', 'Issued a key for ' + recipient + '.', {
    recipient, group_name: group || null, ask_enabled: ask, expires_at: expires ? new Date(expires).toISOString() : null,
  }, revealKey);
}

/** Bind native dialog cancellation, clipboard, visibility and one-time value cleanup.
 * @returns {void}
 */
function bindDialog() {
  control('dismiss').addEventListener('click', () => dialog.close());
  control('toggle-map-password').addEventListener('click', () => setPasswordVisible(control('new-map-password').type === 'password'));
  control('copy-value').addEventListener('click', copyCredential);
  control('catalog-key-issue').addEventListener('submit', issueKey);
  dialog.addEventListener('cancel', event => {
    if (saving) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    clearDialog();
    focusRecord();
  });
  window.addEventListener('pagehide', () => {
    if (dialog.open) dialog.close();
    clearDialog();
  });
}

start();

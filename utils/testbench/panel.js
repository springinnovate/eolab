/** Local controls for the EOLab request simulator. */
/** @typedef {ReturnType<import("./bench.mjs").Bench["report"]>} Snapshot */
/** @typedef {import("./activities.mjs").Group} Group */

/** Find one of the controls declared in the local page.
 * @template {HTMLElement} T
 * @param {string} id Element identifier.
 * @returns {T} Matching control. */
function byId(id) {
    return /** @type {T} */ (document.getElementById(id));
}
const rows = byId("rows");
let nextGroup = 1;
let revision = -1;
let dirty = false;
let busy = false;
let commandId = 0;
let connected = false;
let phase = "";
/** @type {Snapshot["traffic"]["recent"]} */
let recent = [];

/** Format decimal HTTP transfer sizes, with units shared by rates and totals.
 * @param {number} amount Bytes.
 * @returns {string} Size in bytes or decimal multiples. */
function size(amount) {
    const units = ["B", "kB", "MB", "GB", "TB"];
    let unit = 0;
    while (amount >= 1000 && unit < units.length - 1) {
        amount /= 1000;
        unit++;
    }
    return amount.toFixed(unit ? 2 : 0) + " " + units[unit];
}

/** Read the draft mix without disturbing the focused field.
 * @returns {Group[]} Rows in display order, including layer counts only for map users. */
function groups() {
    return [...rows.children].map(row => ({
        id: Number(row.dataset.id), users: row.elements.users.valueAsNumber,
        behavior: row.elements.behavior.value, pace: row.elements.pace.valueAsNumber,
        query: row.elements.query.value.trim(),
        ...(row.elements.behavior.value === "explore" && {
            rasterCount: row.elements.rasterCount.valueAsNumber,
            vectorCount: row.elements.vectorCount.valueAsNumber,
        }),
    }));
}

/** Show settings for the selected activities and enable valid group changes.
 * @returns {void} */
function showDraft() {
    let layerError = "";
    for (const row of rows.children) {
        const {behavior, rasterCount, vectorCount} = row.elements;
        const explore = behavior.value === "explore";
        row.querySelector(".layer-counts").hidden = !explore;
        rasterCount.disabled = vectorCount.disabled = !explore;
        if (!explore || layerError) continue;
        const group = "Group " + row.dataset.id;
        if (!rasterCount.validity.valid || !vectorCount.validity.valid) {
            layerError = group + " needs whole raster and vector counts from 0 to 50.";
        } else if (!rasterCount.valueAsNumber && !vectorCount.valueAsNumber) {
            layerError = group + " needs at least one raster or vector per search.";
        }
    }
    const mix = groups();
    byId("explore-note").hidden = !mix.some(group => group.behavior === "explore");
    const count = mix.reduce((sum, row) => sum + row.users, 0);
    const perMinute = mix.reduce((sum, row) => sum + row.users * row.pace, 0);
    const valid = !layerError && !rows.querySelector("input:invalid") && count <= 80;
    byId("estimate").textContent = valid ? count + " of 80 users · up to " + (perMinute / 60).toFixed(1) + " requests/s"
        : layerError || "Use up to 80 users and 1–60 requests/min per user.";
    const stopped = phase === "Stopped";
    byId("start").hidden = !stopped;
    byId("start").disabled = busy || !connected || !valid || count === 0;
    byId("stop").hidden = stopped || !phase;
    byId("pause").hidden = !["Running", "Paused"].includes(phase);
    byId("pause").textContent = phase === "Paused" ? "Resume" : "Pause";
    byId("preset").hidden = !stopped;
    byId("add").disabled = !phase || mix.length >= 80;
    byId("apply").hidden = stopped || !phase;
    byId("apply").disabled = busy || !connected || !dirty || !valid;
    byId("dirty").textContent = dirty && !stopped ? "Changes pending" : "";
    for (const button of rows.querySelectorAll("button")) button.disabled = mix.length === 1;
}

/** Mark local edits as pending until Start test or Apply changes.
 * @returns {void} */
function edited() {
    dirty = true;
    showDraft();
}

/** Append one editable group using its stable number for request history.
 * @param {Group} group Initial settings, including the applied counts when restoring a map group.
 * @returns {void} */
function appendGroup(group) {
    const template = /** @type {HTMLTemplateElement} */ (byId("group"));
    const row = /** @type {HTMLFieldSetElement} */ (template.content.firstElementChild.cloneNode(true));
    row.dataset.id = group.id;
    nextGroup = Math.max(nextGroup, group.id + 1);
    row.querySelector("legend").textContent = "Group " + group.id;
    for (const name of ["users", "behavior", "query", "pace"]) row.elements[name].value = group[name];
    if (group.behavior === "explore") {
        row.elements.rasterCount.value = group.rasterCount;
        row.elements.vectorCount.value = group.vectorCount;
    }
    const button = row.querySelector("button");
    button.setAttribute("aria-label", "Remove group " + group.id);
    button.onclick = () => {
        row.remove();
        edited();
        byId("add").focus();
    };
    rows.append(row);
}

/** Plot the last minute against a zero baseline. Numeric rates are always visible.
 * @param {string} key Counter name.
 * @param {number[]} points Samples in time order.
 * @returns {void} */
function plot(key, points) {
    const canvas = byId(key + "-plot");
    const ctx = canvas.getContext("2d");
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
    canvas.height = Math.round(canvas.clientHeight * devicePixelRatio);
    const peak = Math.max(1, ...points);
    ctx.fillStyle = getComputedStyle(canvas).color;
    const width = canvas.width / 60;
    points.forEach((value, index) => {
        const height = Math.round(value / peak * canvas.height);
        ctx.fillRect((60 - points.length + index) * width, canvas.height - height, Math.max(1, width - 1), height);
    });
}

/** Show completed requests, keeping all server strings as plain text.
 * @returns {void} */
function showLog() {
    const log = byId("log");
    log.replaceChildren();
    for (const read of recent) {
        if (byId("errors-only").checked && read.outcome !== "failed") continue;
        const row = log.insertRow();
        row.className = read.outcome;
        for (const value of [new Date(read.time).toLocaleTimeString(), read.user, read.action ?? read.path,
            read.status || "—", read.ms + " ms", size(read.sent), size(read.received), read.detail]) {
            row.insertCell().textContent = value;
        }
    }
    byId("empty").hidden = Boolean(log.rows.length);
    byId("empty").textContent = byId("errors-only").checked ? "No recent failures." : "No requests yet.";
}

/** Apply live measurements while leaving any unsaved row edits alone.
 * @param {Snapshot} data Measurements returned by the local controller.
 * @returns {void} */
function render(data) {
    phase = data.phase;
    byId("phase").dataset.phase = phase;
    byId("phase").textContent = phase;
    const address = data.address + ":" + data.port;
    byId("site").textContent = (data.site === address ? address : data.site + " · " + address) +
        (data.version ? " · " + data.version : "");
    byId("notice").textContent = data.message;
    byId("notice").hidden = !data.message;
    const {recording} = data;
    const file = byId("recording");
    file.classList.toggle("failed", recording?.state === "Failed");
    if (!recording) file.textContent = "Each test saves a separate recording in artifacts/testbench.";
    else if (recording.state === "Failed") {
        file.textContent = "Recording failed. Check disk space and write access before starting again. " + recording.file;
    } else {
        file.textContent = recording.state + " · " + recording.file;
    }
    if (!dirty && revision !== data.revision) {
        rows.replaceChildren();
        data.groups.forEach(appendGroup);
        revision = data.revision;
    }
    byId("users").textContent = data.users;
    const {traffic} = data;
    for (const key of ["active", "failed", "cancelled"]) byId(key).textContent = traffic[key];
    for (const key of ["median", "p95"]) byId(key).textContent = traffic[key] === null ? "—" : traffic[key] + " ms";
    for (const key of ["started", "finished", "sent", "received"]) {
        const values = traffic.history.map(sample => sample[key]);
        const rate = phase === "Stopped" ? 0 : values.at(-1) ?? 0;
        const bytes = key === "sent" || key === "received";
        byId(key + "-rate").textContent = bytes ? size(rate) + "/s" : rate.toFixed(1);
        byId(key).textContent = (bytes ? size(traffic[key]) : traffic[key]) + " " + (key === "started" ? "sent" : key);
        plot(key, values);
    }
    const totals = byId("totals");
    totals.replaceChildren();
    byId("breakdown").hidden = !traffic.routes.length;
    for (const route of traffic.routes) {
        const row = totals.insertRow();
        for (const value of [route.path, route.finished, route.failed, route.median + " ms", route.p95 + " ms"]) {
            row.insertCell().textContent = value;
        }
    }
    recent = traffic.recent;
    showLog();
}

/** Send deliberate commands once and poll while the panel is open.
 * @param {string} action Control choice or status refresh.
 * @returns {Promise<void>} Completes after showing the result or connection problem. */
async function command(action) {
    if (busy && action === "status") return;
    const id = ++commandId;
    busy = true;
    const edit = action === "start" || action === "apply";
    const error = byId("error");
    if (edit) {
        byId("start").disabled = true;
        byId("apply").disabled = true;
    }
    if (action !== "status") error.hidden = true;
    try {
        const response = await fetch("/control", {
            method: "POST", headers: {"Content-Type": "application/json"}, signal: AbortSignal.timeout(4000),
            body: JSON.stringify({action, ...(edit ? {groups: groups(), revision} : {})}),
        });
        const data = await response.json();
        if (id !== commandId) return;
        if (!connected) error.hidden = true;
        connected = true;
        if (!response.ok) {
            error.textContent = data.error;
            error.hidden = false;
            return;
        }
        if (edit) {
            revision = data.revision;
            dirty = false;
        }
        render(data);
    } catch {
        if (id !== commandId) return;
        connected = false;
        error.textContent = "Lost contact with the panel. Check the local server. Use Ctrl+C there to stop immediately.";
        error.hidden = false;
    } finally {
        if (id === commandId) {
            busy = false;
            showDraft();
        }
    }
}

rows.oninput = edited;
byId("add").onclick = () => {
    appendGroup({id: nextGroup, users: 1, behavior: "search", pace: 12, query: ""});
    edited();
    rows.lastElementChild.elements.users.focus();
};
byId("preset").onclick = () => {
    rows.replaceChildren();
    nextGroup = 1;
    appendGroup({id: 1, users: 16, behavior: "search", pace: 12, query: ""});
    appendGroup({id: 2, users: 16, behavior: "pixel", pace: 12, query: ""});
    appendGroup({id: 3, users: 8, behavior: "box", pace: 6, query: ""});
    edited();
};
for (const action of ["start", "apply", "pause", "stop"]) {
    byId(action).onclick = () => command(action === "pause" && phase === "Paused" ? "resume" : action);
}
byId("errors-only").onchange = showLog;
await command("status");
setInterval(() => command("status"), 1000);

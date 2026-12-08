/** License review and password entry for a single published map. */
import { safeCatalogHttpReference } from "../catalog-curated-metadata.js";

const actionLabels = { view: "View on the map", analyze: "Analyze", downloads: "Download source data" };

/**
 * Show the catalog datasets, licenses and actions available to people who open this map.
 * @param {Document} doc Authoring page.
 * @param {Object} review Server-reviewed dataset list, rights, and disclosure identifier.
 * @param {boolean} editing Whether the map may already have a password.
 * @return {Promise<Object|undefined|null>} Consent for a protected map, undefined after public acceptance, or null on cancel.
 */
export function reviewMapSharing(doc, review, editing) {
    const dialog = doc.querySelector("#shared-map-review");
    const form = dialog.querySelector("form");
    const list = form.querySelector("[data-datasets]");
    const submit = form.querySelector('button[type="submit"]');
    const { password, confirmed } = form.elements;
    list.replaceChildren();
    for (const dataset of review.datasets) {
        const item = doc.createElement("li");
        const title = doc.createElement("strong");
        title.textContent = dataset.title;
        item.append(title);
        for (const license of dataset.licenses) {
            const line = doc.createElement("p");
            line.append(license.summary);
            const url = safeCatalogHttpReference(license.url);
            if (url) {
                const terms = doc.createElement("a");
                terms.textContent = "Full license";
                terms.href = url;
                terms.target = "_blank";
                terms.rel = "noopener noreferrer";
                line.append(" ", terms);
            }
            item.append(line);
        }
        const uses = doc.createElement("p");
        uses.textContent = dataset.blocker || dataset.actions.map(action => actionLabels[action]).join(" · ");
        item.append(uses);
        list.append(item);
    }
    form.reset();
    form.querySelector("[data-restricted]").hidden = !review.password_required;
    confirmed.required = review.password_required;
    password.required = review.password_required && !editing;
    form.querySelector("[data-password-label]").textContent = editing
        ? "Map password (leave blank to keep the current password)" : "Map password";
    submit.textContent = editing ? "Save map" : "Publish map";
    submit.disabled = review.datasets.some(dataset => dataset.blocker);
    return new Promise(resolve => {
        let decision = null;
        form.onsubmit = event => {
            event.preventDefault();
            if (submit.disabled) return;
            decision = review.password_required ? {
                confirmed: confirmed.checked, review_id: review.review_id,
                ...(password.value ? { password: password.value } : {}),
            } : undefined;
            dialog.close();
        };
        form.querySelector("[data-cancel]").onclick = () => dialog.close();
        dialog.addEventListener("close", () => {
            form.reset();
            form.onsubmit = null;
            resolve(decision);
        }, { once: true });
        dialog.showModal();
    });
}

/**
 * Let a viewer open this map with its password. The password stays out of storage and links.
 * @param {Document} doc Viewer page.
 * @param {function(string):Promise<null>} submit Redeem the password for this map.
 * @return {Promise<boolean>} Whether the viewer unlocked this map.
 */
export function unlockSharedMap(doc, submit) {
    const dialog = doc.querySelector("#shared-map-unlock");
    const form = dialog.querySelector("form");
    const input = form.elements.password;
    const open = form.querySelector('button[type="submit"]');
    const status = form.querySelector('[role="status"]');
    input.value = "";
    status.textContent = "";
    open.disabled = false;
    return new Promise(resolve => {
        let unlocked = false;
        form.onsubmit = async event => {
            event.preventDefault();
            if (open.disabled) return;
            open.disabled = true;
            try {
                await submit(input.value);
                unlocked = true;
                if (dialog.open) dialog.close();
            } catch (error) {
                status.textContent = error.message;
                input.select();
                input.focus();
            } finally {
                open.disabled = false;
            }
        };
        form.querySelector("[data-cancel]").onclick = () => dialog.close();
        dialog.addEventListener("close", () => {
            input.value = "";
            form.onsubmit = null;
            resolve(unlocked);
        }, { once: true });
        dialog.showModal();
        input.focus();
    });
}

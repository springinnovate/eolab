/** License review and password entry for a single published map. */
import { safeCatalogHttpReference } from "../catalog-curated-metadata.js";

const actionLabels = { view: "View on the map", analyze: "Analyze", downloads: "Download source data" };

/**
 * @typedef {Object} ReviewedDataset
 * @property {string} title Catalog name of an included dataset.
 * @property {Array<{summary:string, url:string|null}>} licenses Terms recorded for this dataset.
 * @property {Array<keyof typeof actionLabels>} actions Uses available to map visitors.
 * @property {string|null} blocker Reason this dataset cannot be shared, when applicable.
 */

/**
 * Show each dataset's sharing terms and confirm any change to who can open the map.
 * @param {Document} doc Authoring page.
 * @param {{datasets:ReviewedDataset[], password_required:boolean, review_id:string}} review Server decision for the captured map.
 * @param {boolean} editing Whether the publisher is updating an existing map.
 * @param {boolean} passwordProtected Whether the saved revision requires a password.
 * @return {Promise<{confirmed:boolean, review_id:string, password?:string, remove_password?:boolean}|undefined|null>}
 * Access confirmation, undefined for unchanged public access, or null on cancel.
 */
export function reviewMapSharing(doc, review, editing, passwordProtected) {
    const dialog = doc.querySelector("#shared-map-review");
    const form = dialog.querySelector("form");
    const list = form.querySelector("[data-datasets]");
    const blockerNotice = form.querySelector("#shared-map-blockers");
    const blockerReasons = form.querySelector("#shared-map-blocker-reasons");
    const submit = form.querySelector('button[type="submit"]');
    const { password, confirmed } = form.elements;
    list.replaceChildren();
    blockerReasons.replaceChildren();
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
        if (dataset.blocker) {
            const reason = doc.createElement("li");
            reason.textContent = `${dataset.title} — ${dataset.blocker}`;
            blockerReasons.append(reason);
        } else {
            const uses = doc.createElement("p");
            uses.textContent = dataset.actions.map(action => actionLabels[action]).join(" · ");
            item.append(uses);
        }
        list.append(item);
    }
    form.reset();
    const hasBlockers = review.datasets.some(dataset => dataset.blocker);
    const needsConsent = review.password_required && !hasBlockers;
    const removePassword = passwordProtected && !review.password_required && !hasBlockers;
    form.querySelector("#shared-map-review-heading").textContent = removePassword
        ? "Remove the map password?" : "Review datasets shared by this map";
    form.querySelector("[data-remove-password]").hidden = !removePassword;
    dialog.setAttribute("aria-describedby", removePassword ? "shared-map-password-warning" : "shared-map-blocker-reasons");
    blockerNotice.hidden = !hasBlockers;
    form.querySelector("[data-restricted]").hidden = !needsConsent;
    confirmed.required = needsConsent;
    password.required = needsConsent && !passwordProtected;
    form.querySelector("[data-password-label]").textContent = passwordProtected
        ? "Map password (leave blank to keep the current password)" : "Map password";
    submit.textContent = removePassword ? "Remove password and save" : editing ? "Save map" : "Publish map";
    submit.disabled = hasBlockers;
    return new Promise(resolve => {
        let decision = null;
        form.onsubmit = event => {
            event.preventDefault();
            if (submit.disabled) return;
            if (removePassword) {
                decision = {confirmed: true, review_id: review.review_id, remove_password: true};
            } else if (needsConsent) {
                decision = {
                    confirmed: confirmed.checked, review_id: review.review_id,
                    ...(password.value ? { password: password.value } : {}),
                };
            } else {
                decision = undefined;
            }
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

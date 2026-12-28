/** Review map publication permissions and open password-protected maps. */
import { safeCatalogHttpReference } from "../catalog-curated-metadata.js";

const actionLabels = { view: "View on the map", analyze: "Analyze", downloads: "Download source data" };

/**
 * @typedef {Object} ReviewedDataset
 * @property {string} title Catalog name of an included dataset.
 * @property {Array<{summary:string, url:string|null}>} licenses Terms recorded for this dataset.
 * @property {Array<keyof typeof actionLabels>} actions Uses available to map visitors.
 * @property {string|null} blocker Reason this dataset cannot be shared, when applicable.
 * @property {string[]} layer_names Included layers using this blocked dataset.
 * @property {boolean} needs_access_key Whether this browser can use a key to resolve the blocker.
 */

/**
 * @typedef {{datasets:ReviewedDataset[], password_required:boolean, review_id:string}} PublicationReview
 * @typedef {{confirmed:boolean, review_id:string, password?:string, remove_password?:boolean}|undefined|null} SharingDecision
 */

/**
 * Replace the dataset disclosures and reset consent to match the latest review.
 * @param {Document} doc Authoring page.
 * @param {HTMLDialogElement} dialog Map review dialog.
 * @param {PublicationReview} review Server decision for the captured map.
 * @param {boolean} editing Whether the publisher is updating an existing map.
 * @param {boolean} passwordProtected Whether the saved revision requires a password.
 * @return {void}
 */
function showPublicationReview(doc, dialog, review, editing, passwordProtected) {
    const form = dialog.querySelector("form");
    const list = form.querySelector("[data-datasets]");
    const blockerNotice = form.querySelector("#shared-map-blockers");
    const blockerReasons = form.querySelector("#shared-map-blocker-reasons");
    const submit = form.querySelector('button[type="submit"]');
    const { password, confirmed } = form.elements;
    list.replaceChildren();
    blockerReasons.replaceChildren();
    const layersByReason = new Map();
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
            let layers = layersByReason.get(dataset.blocker);
            if (!layers) {
                const reason = doc.createElement("li");
                reason.textContent = dataset.blocker;
                layers = doc.createElement("ul");
                layersByReason.set(dataset.blocker, layers);
                reason.append(layers);
                blockerReasons.append(reason);
            }
            for (const name of dataset.layer_names) {
                const layer = doc.createElement("li");
                layer.textContent = name === dataset.title ? name : `${name} (from ${dataset.title})`;
                layers.append(layer);
            }
        } else {
            const uses = doc.createElement("p");
            uses.textContent = dataset.actions.map(action => actionLabels[action]).join(" · ");
            item.append(uses);
        }
        list.append(item);
    }
    form.reset();
    const hasBlockers = layersByReason.size > 0;
    const needsConsent = review.password_required && !hasBlockers;
    const removePassword = passwordProtected && !review.password_required && !hasBlockers;
    const omittingLayers = !form.querySelector("#shared-map-omissions").hidden;
    form.querySelector("#shared-map-review-heading").textContent = removePassword
        ? "Remove the map password?" : omittingLayers ? "Save without missing layers?" : "Review datasets shared by this map";
    form.querySelector("[data-remove-password]").hidden = !removePassword;
    const description = removePassword ? "shared-map-password-warning" : "shared-map-blocker-reasons";
    dialog.setAttribute("aria-describedby", omittingLayers ? `shared-map-omissions ${description}` : description);
    blockerNotice.hidden = !hasBlockers;
    const licenses = form.querySelector("[data-licenses]");
    licenses.hidden = !review.datasets.length;
    licenses.open = !hasBlockers;
    form.querySelector("[data-key-entry]").hidden = !review.datasets.some(dataset => dataset.needs_access_key);
    form.querySelector("[data-restricted]").hidden = !needsConsent;
    confirmed.required = needsConsent;
    password.required = needsConsent && !passwordProtected;
    form.querySelector("[data-password-label]").textContent = passwordProtected
        ? "Map password (leave blank to keep the current password)" : "Map password";
    submit.textContent = removePassword ? "Remove password and save" :
        omittingLayers ? "Save without missing layers" : editing ? "Save map" : "Publish map";
    submit.disabled = hasBlockers;
}

/**
 * Keep omissions visible while the publisher registers keys and reviews current terms.
 * Only explicit submission can confirm the latest review or remove a password.
 * @param {Document} doc Authoring page.
 * @param {PublicationReview} initialReview Server decision for the captured map.
 * @param {boolean} editing Whether the publisher is updating an existing map.
 * @param {boolean} passwordProtected Whether the destination already requires a password.
 * @param {(block:string)=>Promise<string|null>} useAccessKey Register a key and return any browser warning.
 * @param {()=>Promise<PublicationReview>} reviewAgain Request fresh permissions for exactly the captured map.
 * @param {string[]} [omittedLayers] Position and label of each missing layer the save would remove.
 * @return {Promise<SharingDecision>} Confirmation, undefined for public access or null on cancel.
 */
export function reviewMapSharing(doc, initialReview, editing, passwordProtected, useAccessKey, reviewAgain, omittedLayers = []) {
    const dialog = doc.querySelector("#shared-map-review");
    const form = dialog.querySelector("form");
    const submit = form.querySelector('button[type="submit"]');
    const key = form.querySelector("[data-access-key]");
    const use = form.querySelector("[data-use-key]");
    const retry = form.querySelector("[data-recheck]");
    const status = form.querySelector("[data-key-status]");
    const {password, confirmed} = form.elements;
    form.querySelector("#shared-map-omissions").hidden = omittedLayers.length === 0;
    form.querySelector("[data-omitted-layers]").replaceChildren(...omittedLayers.map(label => {
        const row = doc.createElement("li");
        row.textContent = label;
        return row;
    }));
    let review = initialReview;
    let active = true;
    showPublicationReview(doc, dialog, review, editing, passwordProtected);
    status.textContent = key.value = "";
    retry.hidden = true;
    key.disabled = use.disabled = retry.disabled = false;

    /**
     * Recheck this draft without submitting it. Ignore replies after Back or Escape.
     * @param {boolean} register Whether to use the pasted key before checking permissions.
     * @return {Promise<void>} Completion after displaying new terms or recovery instructions.
     */
    async function checkAccess(register) {
        if (use.disabled) return;
        if (register && !key.value.trim()) {
            status.textContent = "Paste an access key first.";
            key.focus();
            return;
        }
        key.disabled = use.disabled = retry.disabled = true;
        status.textContent = "Checking access…";
        try {
            const block = key.value;
            key.value = "";
            const warning = register ? await useAccessKey(block) : null;
            if (!active || !dialog.open) return;
            retry.hidden = false;
            const updated = await reviewAgain();
            if (!active || !dialog.open) return;
            review = updated;
            showPublicationReview(doc, dialog, review, editing, passwordProtected);
            retry.hidden = !warning;
            status.textContent = submit.disabled
                ? warning ?? "Access checked. The listed layers still can’t be published."
                : "Access confirmed. Review the datasets before saving.";
        } catch (error) {
            if (!active || !dialog.open) return;
            status.textContent = error.message;
        } finally {
            if (active && dialog.open) {
                key.disabled = use.disabled = retry.disabled = false;
                if (!form.querySelector("[data-key-entry]").hidden) key.focus();
                else form.querySelector("#shared-map-review-heading").focus();
            }
        }
    }
    use.onclick = () => checkAccess(true);
    retry.onclick = () => checkAccess(false);
    return new Promise(resolve => {
        let decision = null;
        form.onsubmit = event => {
            event.preventDefault();
            if (submit.disabled) return;
            if (passwordProtected && !review.password_required) {
                decision = {confirmed: true, review_id: review.review_id, remove_password: true};
            } else if (review.password_required) {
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
            active = false;
            use.onclick = retry.onclick = null;
            key.value = "";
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

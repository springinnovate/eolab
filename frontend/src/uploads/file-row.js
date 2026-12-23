/** Present a private upload and the map copies that use it. */

/** @typedef {{key:string, label:string, visible:boolean, canRemove:boolean}} UploadMapCopy A retained layer in drawing order. */

/**
 * Format stored sizes and server limits using the same binary units.
 * @param {number} bytes File size or storage allowance.
 * @return {string} Readable byte, KiB or MiB quantity.
 */
export function formatUploadBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const unit = bytes < 1024 ** 2 ? 1024 : 1024 ** 2;
    return `${(bytes / unit).toLocaleString(undefined, {maximumFractionDigits: 1})} ${unit === 1024 ? "KiB" : "MiB"}`;
}

/** Display one file, keeping file deletion separate from commands on individual map copies. */
export class UploadRow {
    /**
     * Build the always-visible file facts and a disclosure of secondary actions.
     * @param {Document} document Browser document.
     * @param {import("./api.js").UploadSummary} upload This browser's stored file.
     * @param {string} label Name with the saved date and ordinal for duplicate names.
     * @param {Object} actions Commands bound to this file by the upload manager.
     * @param {()=>void} actions.add Add the stored file once.
     * @param {((key:string)=>void)|null} actions.reveal Focus a copy when Map layers is available.
     * @param {(key:string)=>void} actions.removeFromMap Remove a specific copy when permitted.
     * @param {()=>void} actions.confirm Ask before permanently deleting this file.
     */
    constructor(document, upload, label, actions) {
        this.document = document;
        this.upload = upload;
        this.label = label;
        this.actions = actions;
        this.row = document.createElement("li");
        const name = document.createElement("strong");
        name.textContent = label;
        const description = document.createElement("span");
        description.className = "upload-file-description";
        const expiry = new Date(upload.expires_at);
        const date = expiry.toLocaleString(undefined, {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"});
        const kind = upload.kind === "raster" ? "Raster mask" : "Polygons";
        description.textContent = `${kind} · ${formatUploadBytes(upload.size_bytes)} · Expires ${date}`;
        description.title = expiry.toLocaleString();
        this.add = this.button("Add to map", actions.add);
        this.included = document.createElement("span");
        this.included.className = "upload-membership";
        this.more = this.button("•••", () => this.expand(this.commands.hidden));
        this.more.className = "upload-more";
        this.more.title = "More actions";
        this.more.setAttribute("aria-label", `More actions for ${label}`);
        this.commands = document.createElement("div");
        this.commands.id = `upload-actions-${upload.id}`;
        this.commands.className = "upload-commands";
        this.commands.setAttribute("role", "group");
        this.commands.setAttribute("aria-label", `Actions for ${label}`);
        this.more.setAttribute("aria-controls", this.commands.id);
        this.deleteFile = this.button("Delete uploaded file…", actions.confirm);
        this.deleteFile.className = "upload-delete";
        this.deleteFile.setAttribute("aria-haspopup", "dialog");
        this.row.append(name, this.add, this.included, this.more, description, this.commands);
        this.expand(false);
        this.row.addEventListener("contextmenu", event => {
            if (this.more.disabled || this.commands.contains(event.target)) return;
            event.preventDefault();
            this.expand(true);
        });
        this.row.addEventListener("keydown", event => {
            if (event.defaultPrevented || event.isComposing || this.more.disabled) return;
            if (event.key === "F10" && event.shiftKey) {
                event.preventDefault();
                this.expand(true);
            } else if (!this.commands.hidden && event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                this.expand(false);
                this.more.focus();
            } else if (!this.commands.hidden && ["ArrowDown", "ArrowUp"].includes(event.key)) {
                event.preventDefault();
                const index = this.buttons.indexOf(document.activeElement);
                const next = event.key === "ArrowDown" ? index + 1 : (index < 0 ? -1 : index - 1);
                this.buttons[(next + this.buttons.length) % this.buttons.length].focus();
            }
        });
    }

    /** Name an action for its file or map copy.
     * @param {string} text Visible command.
     * @param {()=>void} act Run this command.
     * @param {string} [target] Specific copy label when the command acts on a layer.
     * @return {HTMLButtonElement} Native keyboard-operable command.
     */
    button(text, act, target = this.label) {
        const button = this.document.createElement("button");
        button.type = "button";
        button.textContent = text;
        button.setAttribute("aria-label", `${text} for ${target}`);
        button.addEventListener("click", () => {
            if (!button.disabled && this.row.contains(button)) act();
        });
        return button;
    }

    /** Open the file commands on their first button or collapse them in place.
     * @param {boolean} open Whether to show more actions.
     * @param {boolean} [focus=true] Move to the first command on explicit invocation only.
     * @return {void}
     */
    expand(open, focus = true) {
        this.commands.hidden = !open;
        this.more.setAttribute("aria-expanded", String(open));
        if (open && focus) this.buttons[0].focus();
    }

    /** Refresh membership without replacing focused controls when unrelated layers change.
     * @param {UploadMapCopy[]} copies Retained copies of this file, including hidden ones.
     * @return {void}
     */
    setCopies(copies) {
        if (this.copies?.length === copies.length && copies.every(({key, label, visible, canRemove}, i) =>
            key === this.copies[i].key && label === this.copies[i].label && visible === this.copies[i].visible &&
            canRemove === this.copies[i].canRemove)) return;
        const hadFocus = this.commands.contains(this.document.activeElement);
        this.copies = copies;
        const count = copies.length;
        this.add.hidden = count > 0;
        this.included.hidden = !count;
        this.included.textContent = !this.actions.reveal ? "✓ On map"
            : count > 1 ? `${count} on map · ${copies.filter(copy => copy.visible).length} visible`
            : copies[0]?.visible ? "✓ On map" : "On map · Hidden";
        this.commands.replaceChildren();
        this.buttons = [];
        // With Map layers unavailable, offer only the browser's own file action. Keep copy details private.
        const actionable = this.actions.reveal ? copies : copies.filter(copy => copy.canRemove).slice(0, 1);
        for (const [index, copy] of actionable.entries()) {
            const target = count === 1 ? copy.label : `${copy.label} (${index + 1} of ${count})`;
            const subject = !this.actions.reveal ? this.label : copy.label === this.label ? target : `${target} from ${this.label}`;
            if (this.actions.reveal) {
                const heading = this.document.createElement("span");
                heading.textContent = `${target} · ${copy.visible ? "Visible" : "Hidden"}`;
                this.commands.append(heading);
                const reveal = this.button("Show in Map layers", () => this.actions.reveal(copy.key), subject);
                this.commands.append(reveal);
                this.buttons.push(reveal);
            }
            if (copy.canRemove) {
                const remove = this.button("Remove from map", () => this.actions.removeFromMap(copy.key), subject);
                this.commands.append(remove);
                this.buttons.push(remove);
            }
        }
        const detail = this.document.createElement("span");
        detail.textContent = copies.some(copy => copy.canRemove) ? "Removing a layer keeps the uploaded file."
            : `Uploaded ${new Date(this.upload.created_at).toLocaleString()}`;
        this.commands.append(detail, this.deleteFile);
        this.buttons.push(this.deleteFile);
        this.setDisabled(this.more.disabled);
        if (hadFocus) this.more.focus();
    }

    /** Disable conflicting commands while this browser changes the stored files or map.
     * @param {boolean} disabled Whether a file action is blocked.
     * @return {void}
     */
    setDisabled(disabled) {
        this.more.disabled = this.add.disabled = disabled;
        for (const button of this.buttons) button.disabled = disabled;
    }
}

/** Connect to a shared annotation layer or change your contributor name. */
export class AnnotationSessionsView {
    /** Build the connection/name dialog and wire Map layers actions.
     * @param {Document} document Browser document.
     * @param {Object} actions Commands supplied by the session controller.
     * @param {(mode:string,value:string,name:string,localId:string|null)=>Promise<void>} actions.connect Create or join a shared layer.
     * @param {(localId:string,name:string)=>Promise<void>} actions.rename Save your contributor name.
     * @param {(localId:string)=>Promise<void>} actions.recover Keep a personal drawing and reopen the shared contribution.
     * @param {()=>Promise<void>} actions.retryList Retry a failed membership lookup.
     * @param {(id:string)=>void} actions.reveal Show a retained shared drawing in Map layers.
     * @param {(id:string)=>void} actions.remove Remove one retained shared drawing with Undo.
     * @param {(reference:{id:string,joinCode:string})=>Promise<void>} actions.addLayer Add a joined layer to this map.
     */
    constructor(document, actions) {
        this.document = document;
        this.dialog = document.createElement("dialog");
        this.dialog.className = "shared-annotation-dialog";
        this.heading = document.createElement("h2"); this.heading.id = "shared-annotation-dialog-title";
        this.heading.tabIndex = -1;
        this.dialog.setAttribute("aria-labelledby", this.heading.id);
        this.form = document.createElement("form");
        this.layerName = this.field("Layer name", 160);
        this.code = this.field("Join code", 8); this.code.input.autocapitalize = "characters";
        this.name = this.field("Your name", 160);
        this.library = document.querySelector("#joined-layer-list");
        this.libraryStatus = document.querySelector("#joined-layer-status");
        this.search = document.querySelector("#find-shared-layer");
        this.search.addEventListener("input", () => this.filterLayers());
        this.reveal = actions.reveal;
        this.remove = actions.remove;
        this.addLayer = actions.addLayer;
        this.layerButtons = [];
        this.help = document.createElement("p");
        this.help.id = "shared-annotation-dialog-help";
        this.dialog.setAttribute("aria-describedby", this.help.id);
        this.status = document.createElement("p"); this.status.setAttribute("role", "status");
        this.submit = document.createElement("button"); this.submit.type = "submit";
        this.cancel = document.createElement("button"); this.cancel.type = "button"; this.cancel.textContent = "Cancel";
        this.cancel.addEventListener("click", () => this.dialog.close());
        this.form.append(this.layerName, this.code, this.name, this.help, this.status, this.submit, this.cancel);
        this.form.addEventListener("submit", event => {
            event.preventDefault();
            if (this.mode === "recover") { void actions.recover(this.localId); return; }
            if (this.mode === "rename") { void actions.rename(this.localId, this.name.input.value.trim()); return; }
            void actions.connect(this.mode, this.mode === "create" ? this.layerName.input.value.trim() : this.code.input.value.trim(), this.name.input.value.trim(), this.localId);
        });
        this.dialog.append(this.heading, this.form); document.body.append(this.dialog);
        document.querySelector("#create-shared-annotation-layer").addEventListener("click", () => this.open("create"));
        document.querySelector("#join-shared-annotation-layer").addEventListener("click", () => this.open("join"));
        this.retryList = document.querySelector("#retry-joined-layers");
        this.retryList.addEventListener("click", () => void actions.retryList());
    }

    /** Create a required, visibly labeled text field.
     * @param {string} label Field label. @param {number} maximum Maximum characters.
     * @return {HTMLLabelElement & {input:HTMLInputElement}} Label with its input.
     */
    field(label, maximum) {
        const wrapper = this.document.createElement("label");
        const text = this.document.createElement("span"); text.textContent = label;
        wrapper.input = this.document.createElement("input"); wrapper.input.required = true;
        wrapper.input.maxLength = maximum; wrapper.input.pattern = ".*\\S.*";
        wrapper.append(text, wrapper.input); return wrapper;
    }

    /** Open a sharing form or explain how to keep both versions after a conflict.
     * @param {"create"|"join"|"contribute"|"rename"|"recover"} mode Form purpose.
     * @param {string|null} [localId=null] Local layer to share or rename yourself in.
     * @param {string} [value=""] Layer name, invitation code, or current contributor name.
     * @return {void}
     * @throws {DOMException} If the native dialog cannot be opened modally.
     */
    open(mode, localId = null, value = "") {
        this.mode = mode; this.localId = localId;
        this.layerName.hidden = mode !== "create"; this.layerName.input.disabled = mode !== "create";
        this.code.hidden = mode !== "join"; this.code.input.disabled = mode !== "join";
        this.name.hidden = this.name.input.disabled = mode === "recover";
        if (mode === "recover") {
            this.heading.textContent = "Resume sharing?";
            this.help.textContent = `EOLab will keep a personal copy of “${value}” in Drawing layers on this device. It will contain only your polygons and notes, including hidden polygons. The map will reopen the latest shared version. Future edits there will be shared.`;
            this.submit.textContent = "Keep copy and resume";
            this.message(""); this.dialog.showModal(); this.cancel.focus();
            return;
        }
        const field = mode === "create" ? this.layerName.input : this.code.input; field.value = value;
        this.heading.textContent = mode === "create" ? "Create shared layer" : "Join shared layer";
        this.submit.textContent = mode === "create" ? "Create shared layer" : mode === "contribute" ? "Join and draw" : "Join shared layer";
        this.help.textContent = mode === "rename" ? "Changes your name only in this shared layer. Your polygons and editing access stay the same."
            : "Everyone with the code can join and see all polygons. You can edit only your own polygons.";
        if (mode === "create" && localId !== null) {
            this.heading.textContent = "Invite contributors";
            this.submit.textContent = "Share drawing";
            const drawing = value ? `“${value}”` : "This drawing";
            this.help.textContent = `${drawing} moves from Drawing layers to Shared layers. Anyone with the join code can join and see all saved polygons and notes, including polygons hidden by a filter. Future edits are shared too. Each contributor can edit only their own polygons.`;
        }
        if (mode === "rename") {
            this.name.input.value = value;
            this.heading.textContent = "Change your name";
            this.submit.textContent = "Save name";
        }
        this.message(""); this.dialog.showModal(); (value ? this.name.input : field).focus();
    }

    /** Display this browser's shared layers and their existing membership actions.
     * @param {{id:string,name:string,joinCode:string}[]} layers Authorized memberships.
     * @return {void}
     */
    showLayers(layers) {
        this.library.replaceChildren();
        this.layerButtons = layers.map(layer => {
            const row = this.document.createElement("div"); row.className = "shared-layer-library-row";
            const name = this.document.createElement("strong"); name.textContent = layer.name;
            const add = this.document.createElement("button"); add.type = "button";
            const reveal = this.document.createElement("button"); reveal.type = "button";
            reveal.textContent = "Show in Map layers";
            const included = this.document.createElement("span"); included.textContent = "✓ On map";
            add.disabled = reveal.disabled = this.submit.disabled;
            const entry = {row, layer, add, reveal, included, localId: null};
            add.addEventListener("click", () => {
                if (entry.localId) this.remove(entry.localId);
                else void this.addLayer({id: layer.id, joinCode: layer.joinCode});
            });
            reveal.addEventListener("click", () => this.reveal(entry.localId));
            row.append(name, included, reveal, add);
            this.library.append(row);
            return entry;
        });
        this.filterLayers();
    }

    /** Apply current map membership without losing keyboard focus or the search term.
     * @param {Map<string,string>} retained Map from shared session id to retained drawing id.
     * @return {void}
     */
    syncMapActions(retained) {
        for (const entry of this.layerButtons) {
            entry.localId = retained.get(entry.layer.id) ?? null;
            entry.included.hidden = entry.reveal.hidden = entry.localId === null;
            entry.add.textContent = entry.localId ? "Remove from map" : "Add to map";
            entry.add.classList.toggle("layer-remove-action", entry.localId !== null);
            entry.add.setAttribute("aria-label", `${entry.add.textContent}: ${entry.layer.name}`);
        }
    }

    /** Filter shared-layer names without a network request. @return {void} */
    filterLayers() {
        const query = this.search.value.trim().toLocaleLowerCase();
        for (const {row, layer} of this.layerButtons) row.hidden = !layer.name.toLocaleLowerCase().includes(query);
    }

    /** Show membership feedback and offer another list request only when loading failed.
     * @param {string} text Visible feedback.
     * @param {boolean} [canRetry] Whether the membership request failed.
     * @return {void}
     */
    libraryMessage(text, canRetry = false) {
        this.libraryStatus.textContent = text;
        this.retryList.hidden = !canRetry;
    }

    /** Show a request error without clearing entered values.
     * @param {string} text User-facing status. @return {void}
     */
    message(text) { this.status.textContent = text; }

    /** Prevent dismissal and repeat submissions while keeping focus inside the pending form.
     * Move focus off the submit button before disabling it so the name can be corrected after a rejection.
     * @param {boolean} busy Whether a request is pending. @return {void}
     */
    busy(busy) {
        if (busy && this.dialog.open && this.document.activeElement === this.submit) {
            (this.mode === "recover" ? this.heading : this.name.input).focus();
        }
        this.submit.disabled = this.cancel.disabled = busy;
        for (const {add, reveal} of this.layerButtons) add.disabled = reveal.disabled = busy;
        this.dialog.oncancel = busy ? event => event.preventDefault() : null;
    }

    /** Close after the connection or name change succeeds. @return {void} */
    connected() { this.dialog.close(); }
}

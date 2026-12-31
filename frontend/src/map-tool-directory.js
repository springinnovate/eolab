/** @typedef {{id:string,name:string,instruction?:string}} MapToolDescription Public browser command from the tool directory. */
/** @typedef {MapToolDescription & {direct:boolean}} MapTool A direct command enters a map mode. Other commands require a choice in Tools. */

/** Match trusted tool descriptions to the current workbench's own commands. */
export class MapToolDirectory {
    /** @type {Map<string, HTMLButtonElement>} */
    #commands;
    /** @type {Map<string, MapTool> | undefined} */
    #tools;
    /** @type {()=>boolean} */
    #canUse;
    /** @type {typeof fetch} */
    #request;

    /** Register the local controls that can be offered to visitors.
     * @param {HTMLElement} root Tools directory containing the workbench buttons.
     * @param {()=>boolean} canUse Whether the visitor can switch tools now.
     * @param {typeof fetch} [request] Same-origin HTTP transport.
     */
    constructor(root, canUse, request = globalThis.fetch.bind(globalThis)) {
        this.#commands = new Map(Array.from(root.querySelectorAll("button[data-map-tool]"),
            button => [button.dataset.mapTool, button]));
        this.#canUse = canUse;
        this.#request = request;
    }

    /** Read the installed descriptions once per workbench. Only local map modes open directly.
     * @param {AbortSignal} signal Cancels a superseded request.
     * @returns {Promise<void>} Resolves when the registered commands have descriptions.
     * @throws {Error} The request failed or was cancelled. A later load can retry.
     */
    async load(signal) {
        if (this.#tools) return;
        const response = await this.#request("/api/tools?kind=browser", {
            cache:"no-store", signal:AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        });
        if (!response.ok) throw new Error("Couldn’t load map tools.");
        const {tools} = await response.json();
        signal.throwIfAborted();
        const installed = new Map();
        for (const {id, name, instruction} of tools) {
            const command = this.#commands.get(id);
            if (command) installed.set(id, {id, name, instruction, direct:Boolean(command.dataset.taskMode)});
        }
        this.#tools = installed;
    }

    /** Look up display text, including for a previous answer whose command is now disabled.
     * @param {string} id Tool identifier from the directory.
     * @returns {MapTool|undefined} The registered description, if loaded.
     */
    get(id) {
        return this.#tools?.get(id);
    }

    /** Recheck permissions and the real control when a visitor follows a recommendation.
     * Search filtering only changes the directory view.
     * @param {string} id Tool identifier from the directory.
     * @returns {HTMLButtonElement|undefined} The enabled button, if still available.
     */
    command(id) {
        const button = this.#commands.get(id);
        if (this.get(id) && this.#canUse() && button.isConnected && !button.hidden && !button.disabled) {
            return button;
        }
    }

    /** List the tools available on this map when sharing or sending a question.
     * @returns {string[]} Enabled command IDs in display order.
     */
    availableIds() {
        return this.#tools ? [...this.#tools.keys()].filter(id => this.command(id)) : [];
    }
}

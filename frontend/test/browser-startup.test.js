import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { editableMapSlugFromPath, namedMapSlugFromPath, privateMapEditFromLocation } from "../src/saved-map-view/api-client.js";
import { SavedMapViewLocalStorage } from "../src/saved-map-view/local-storage.js";

/**
 * Run the actual composition startup with feature boundaries replaced by observers.
 * @param {boolean} sharedViewer Whether this is a published-map viewer.
 * @param {number} status Configuration response status.
 * @param {string} [url="https://viewer.example/"] Browser URL before startup.
 * @param {string} [appTitle="Test"] Site name returned by the configuration endpoint.
 * @return {{start:()=>Promise<void>,release:()=>void,calls:Object[],browser:EventTarget,location:URL,
 * element:(selector:string)=>EventTarget & {selector:string,hidden:boolean,textContent:string}}}
 * Startup, browser navigation boundary, visible controls and observations.
 */
function startup(sharedViewer, status = 200, url = "https://viewer.example/", appTitle = "Test") {
    const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const configurationStart = source.indexOf("async function loadAppGlobalConfiguration()");
    const configurationEnd = source.indexOf("\n/**", configurationStart);
    const identityStart = source.indexOf("function applyAppGlobalConfiguration(");
    const identityEnd = source.indexOf("\n/**", identityStart);
    const applicationStart = source.indexOf("async function startApplication()");
    const applicationEnd = source.indexOf("\nstartApplication();", applicationStart);
    const calls = [];
    const elements = new Map();
    /** Return the same control each time startup addresses it.
     * @param {string} selector Element selector from the page.
     * @return {EventTarget & {selector:string,hidden:boolean,textContent:string}} Test control.
     */
    function element(selector) {
        if (!elements.has(selector)) elements.set(selector, Object.assign(new EventTarget(), {
            selector, hidden: ["#app", "#retry-map-startup"].includes(selector), textContent: "",
        }));
        return elements.get(selector);
    }
    const location = new URL(url);
    const privateMapEdit = privateMapEditFromLocation(location);
    const editableMapSlug = privateMapEdit?.slug ?? editableMapSlugFromPath(location.pathname);
    const browser = Object.assign(new EventTarget(), {
        setTimeout,
        navigator: {},
        location: Object.assign(location, {reload: () => calls.push({reload: location.href})}),
    });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const dependencies = {
        document: {querySelector: element, querySelectorAll: () => []},
        isSharedViewer: sharedViewer,
        namedMapSlug: editableMapSlug ?? namedMapSlugFromPath(location.pathname),
        editableMapSlug,
        privateMapEdit,
        window: browser,
        fetch: async (url, options) => {
            calls.push({url, options});
            await pending;
            return new Response(JSON.stringify({appTitle, appVersion: "0.9.0-10-gabcdef0"}), {status});
        },
        initializeCatalogPaneControls: () => ({}),
        applyMapHeading: () => {},
        applyCatalogSystemState: () => {},
        renderScanLocations: () => {},
        browserSessionStorage: () => null,
        watchApplicationVersion: version => calls.push({watchVersion: version}),
        initializeRenderingDiagnostics: () => {},
        initializeMap: () => ({}),
        EomapLayoutController: class {
            showWorkspace() {}
            /** Exercise the startup connection from the dock to its workspace surface.
             * @param {{selector:string}} panel Selected surface.
             * @param {(listener:(active:boolean)=>void)=>()=>void} subscribe Dock subscription.
             * @return {void}
             */
            registerPanelActivitySource(panel, subscribe) {
                subscribe(active => calls.push({panel: panel.selector, active}));
            }
        },
        bindPanelFadeSettings: () => calls.push({panelSettings: true}),
        /** Record whether startup connected personal storage for this route.
         * @param {Object} page Simulated document.
         * @param {Object|null} stores Personal preference stores when available.
         * @return {Object|null} The supplied stores for the remaining startup steps.
         */
        bindWorkspaceMemory: (page, stores) => {
            calls.push({personalWorkspace: stores !== null && !stores.visitorMap});
            if (stores?.visitorMap) calls.push({visitorMap: stores.visitorMap.key});
            return stores;
        },
        SavedMapViewLocalStorage,
        MapInspectionController: class {
            /** Replay initial activity. @param {(active:boolean)=>void} listener Layout listener.
             * @return {()=>void} Disconnect the test source.
             */
            subscribeClickResultActivity(listener) { listener(false); return () => {}; }
        },
        initializeCatalog: async configuration => {
            calls.push({features: configuration});
            return () => {};
        },
        initializeScanner: async () => {},
    };
    const start = new Function(...Object.keys(dependencies),
        `${source.slice(configurationStart, configurationEnd)}\n` +
        `${source.slice(identityStart, identityEnd)}\n` +
        `${source.slice(applicationStart, applicationEnd)}\nreturn startApplication;`
    )(...Object.values(dependencies));
    return {start, release, calls, browser, location, element};
}

test("the Santa hat stays visible on the site and when viewing or editing a published map", async () => {
    for (const [path, title] of [
        ["/", "EOLab"],
        ["/", "WWF Resilience Platform"],
        ["/", "Regional EOLab"],
        ["/", "Atlas"],
        ["/maps/survey", "Atlas"],
        ["/maps/survey", "WWF Resilience Platform"],
        ["/maps/survey", "EOLab"],
        [`/maps/survey/edit#${"a".repeat(64)}`, "EOLab"],
        ["/admin-eolab/maps/survey/edit", "EOLab"],
    ]) {
        const {start, release, element} = startup(path === "/maps/survey", 200, `https://viewer.example${path}`, title);
        release();
        await start();
        assert.equal(element("#app-title-hat").hidden, false, `${title} at ${path}`);
    }
});

for (const sharedViewer of [false, true]) {
    test(`startup awaits uncached same-origin identity before features (shared=${sharedViewer})`, async () => {
        const {start, release, calls, element} = startup(sharedViewer);
        const running = start();
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0], {url: "/api/config", options: {
            headers: {Accept: "application/json"}, credentials: "same-origin", cache: "no-store",
        }});
        await Promise.resolve();
        assert.equal(calls.length, 1);
        release();
        await running;
        assert.equal(element("#map-startup").hidden, true);
        assert.equal(element("#app").hidden, false);
        assert.deepEqual(calls.slice(1), [
            {personalWorkspace: !sharedViewer}, {panelSettings: true}, {panel: "#map-inspection", active: false},
            {watchVersion: "0.9.0-10-gabcdef0"},
            {features: {appTitle: "Test", appVersion: "0.9.0-10-gabcdef0"}},
        ], "Open the map panels before showing any reload confirmation above them");
    });

    test(`failed identity bootstrap keeps feature controls uninitialized (shared=${sharedViewer})`, async () => {
        const {start, release, calls, element, location} = startup(sharedViewer, 503);
        const running = start();
        release();
        await running;
        assert.equal(calls.length, 1);
        assert.equal(element("#app").hidden, true);
        assert.equal(element("#map-startup").hidden, false);
        const message = element("#map-startup-message").textContent;
        assert.match(message, /couldn.t load the map settings/i);
        assert.doesNotMatch(message, /connection/i, "a 503 does not identify a client connection problem");
        assert.match(message, /reload the map/i);
        assert.equal(element("#retry-map-startup").hidden, false);
        element("#retry-map-startup").dispatchEvent(new Event("click"));
        assert.deepEqual(calls.slice(1), [{reload: location.href}]);
    });
}

test("two tabs wait for the first configuration response before sending the next request", async () => {
    const first = startup(false);
    const second = startup(true);
    const queues = new Map();
    const locks = {
        /** Queue callbacks from both tabs that request the same exclusive lock.
         * @param {string} name Origin-scoped lock name.
         * @param {()=>Promise<Response>} acquire Request to run while holding the lock.
         * @return {Promise<Response>} Result of this tab's configuration request.
         */
        request(name, acquire) {
            const held = (queues.get(name) ?? Promise.resolve()).then(acquire);
            queues.set(name, held.catch(() => {}));
            return held;
        },
    };
    first.browser.navigator.locks = locks;
    second.browser.navigator.locks = locks;
    const opening = [first.start(), second.start()];
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(first.calls[0]?.url, "/api/config");
        assert.equal(second.calls.length, 0);
        first.release();
        await opening[0];
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(second.calls[0]?.url, "/api/config");
    } finally {
        first.release();
        second.release();
        await Promise.all(opening);
    }
});

for (const [path, sharedViewer, reloads] of [
    ["/maps/survey/edit", false, true],
    [`/maps/survey/edit#${"a".repeat(64)}`, false, true],
    ["/maps/survey", true, false],
    ["/admin-eolab/maps/survey/edit", false, false],
    ["/", false, false],
]) {
    test(`fragment navigation reopens only private editors (${path})`, async () => {
        const {start, release, calls, browser, location} = startup(sharedViewer, 200, `https://viewer.example${path}`);
        const running = start();
        location.hash = "b".repeat(64);
        browser.dispatchEvent(new Event("hashchange"));
        assert.deepEqual(calls.filter(call => "reload" in call), reloads ? [{reload: location.href}] : []);
        release();
        await running;
        assert.equal(calls.find(call => "personalWorkspace" in call).personalWorkspace, path === "/");
        assert.equal(calls.find(call => "visitorMap" in call)?.visitorMap,
            path === "/maps/survey" ? SavedMapViewLocalStorage.visitorLayers("survey").key : undefined);
    });
}

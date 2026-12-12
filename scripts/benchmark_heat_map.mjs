/** Time committed cutoff edits through the ordinary EOLab browser, worker and painted WMS tiles.
 * Usage: node scripts/benchmark_heat_map.mjs <isolated-eolab-url> <saved-map.json> [number-of-edits]
 * Use at least 21 accessible catalog rasters with overlapping, varying values in the saved viewport.
 * Install Playwright separately or set PLAYWRIGHT_MODULE to its module URL. CHROME_PATH selects a browser executable.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
const [url, file, edits = "10"] = process.argv.slice(2);
if (!url || !file || !Number.isInteger(Number(edits)) || Number(edits) < 1) throw Error("Supply an isolated EOLab URL, saved map and positive edit count.");
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const view = JSON.parse(await fs.readFile(file,"utf8"));
const browser = await chromium.launch({headless:true, ...(process.env.CHROME_PATH && {executablePath:process.env.CHROME_PATH})});

/** Summarize measured times using the sample median and nearest-rank 95th percentile.
 * @param {number[]} samples Nonempty list of elapsed milliseconds.
 * @return {{trials:number,min:number,median:number,p95:number,max:number}} Timing statistics in milliseconds. */
function summarize(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    return {trials:sorted.length, min:sorted[0], median, p95:sorted[Math.ceil(sorted.length * .95) - 1], max:sorted.at(-1)};
}
try {
    const page = await browser.newPage({viewport:{width:1200,height:800}});
    page.setDefaultTimeout(180000);
    await page.addInitScript(({serialized,origin})=>{
        if (location.origin === origin) localStorage.setItem("eolab.remembered-map-view.v1",serialized);
    }, {serialized:JSON.stringify(view),origin:new URL(url).origin});
    page.on("pageerror", error => console.error("Browser error:",error.message));
    await page.goto(url,{waitUntil:"domcontentloaded"});
    await page.locator("#map.leaflet-container").waitFor();
    const open = page.locator("#open-heat-map");
    if (!await open.isVisible()) {
        const tools = page.locator("#open-map-tools");
        if (await tools.isVisible()) await tools.click();
    }
    await open.click();
    const bar=page.locator("#heat-mode-bar"), status=bar.locator(".heat-mode-status");
    assert.ok(view.layers.length >= 21, "Use a saved map with at least 21 numeric raster layers.");
    await page.waitForFunction(expected => parseInt(document.querySelector("#heat-mode-bar .map-filter-summary")?.textContent,10) === expected, view.layers.length);
    /** Wait for the current result or surface its actual application error.
     * @return {Promise<number>} Browser timestamp after the compositor has had a foreground paint opportunity. */
    async function ready() {
        await page.waitForFunction(()=>document.querySelector("#heat-mode-bar .heat-mode-status")?.textContent==="Heat map up to date" ||
            document.querySelector("#heat-retry")?.hidden===false);
        assert.equal(await status.textContent(),"Heat map up to date");
        return page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(performance.now())))));
    }
    await ready();
    /** Read visible ordinary WMS tile colors and the displayed plan, excluding staged or hidden frames.
     * @return {Promise<{plan:string,tiles:number,colors:string}>} Identity and sampled pixel checksum. */
    async function drawn() {
        return page.evaluate(()=>{
            const images=[...document.querySelectorAll("#map img.leaflet-tile-loaded")].filter(i=>
                i.src.includes("/api/map-rendering/plans/") && !i.closest("[hidden]") && i.complete);
            const canvas=document.createElement("canvas");canvas.width=16;canvas.height=16;
            const ctx=canvas.getContext("2d",{willReadFrequently:true});
            let hash=2166136261;
            for(const tile of images.sort((a,b)=>a.style.transform.localeCompare(b.style.transform))) {
                ctx.clearRect(0,0,16,16);ctx.drawImage(tile,0,0,16,16);
                for(const byte of ctx.getImageData(0,0,16,16).data) hash=Math.imul(hash^byte,16777619)>>>0;
            }
            return {plan:images[0]?.src.match(/plans\/([^/]+)\//)?.[1],tiles:images.length,colors:hash.toString(16)};
        });
    }
    let prior=await drawn();assert.ok(prior.plan && prior.tiles>0,"No painted GeoServer tiles.");
    const initial=await bar.locator(".map-filter-summary").textContent(), measurements=[];
    /** Measure one committed control change through paint and check that a different result is visible.
     * @param {string} action Type of edit. @param {import("playwright").Locator} control Input to change.
     * @param {number|string} value New control value. @return {Promise<void>} Completes after verifying drawn pixels. */
    async function measure(action, control, value) {
        const start = await control.evaluate((input, next) => {
            performance.clearResourceTimings();
            performance.setResourceTimingBufferSize(4096);
            const start = performance.now();
            input.value = String(next);
            input.dispatchEvent(new Event("input", {bubbles: true}));
            input.dispatchEvent(new Event("change", {bubbles: true}));
            return start;
        }, value);
        const elapsed = await ready() - start;
        const now = await drawn();
        assert.ok(now.plan && now.plan !== prior.plan && now.tiles > 0, "The new GeoServer plan was not painted.");
        assert.notEqual(prior.colors, now.colors, "The sampled WMS pixels did not change on this fixture.");
        const resources = await page.evaluate(start => performance.getEntriesByType("resource")
            .filter(entry => entry.startTime >= start)
            .map(entry => ({path: new URL(entry.name).pathname, end: Math.round(entry.responseEnd - start)})), start);
        const measurement = {action, value, ms: Math.round(elapsed), tiles: now.tiles,
            submitMs: resources.find(entry => entry.path.endsWith("/model-runs"))?.end,
            publishedMs: resources.find(entry => entry.path.endsWith("/rendering/layers"))?.end,
            planMs: resources.find(entry => entry.path.endsWith("/map-rendering/plans"))?.end,
            lastTileMs: Math.max(0, ...resources.filter(entry => entry.path.endsWith("/wms")).map(entry => entry.end))};
        if (action === "minimum") {
            assert.equal(measurement.submitMs, undefined);
            assert.equal(measurement.publishedMs, undefined);
        }
        console.log(JSON.stringify(measurement));
        measurements.push(measurement);
        prior = now;
    }
    const inputs = [45,80,35,75,25,70,40,85,50,65];
    for (let i = 0; i < Number(edits); i++) {
        await measure("overall", page.locator("#heat-overall"), inputs[i % inputs.length]);
    }
    const first = page.locator(".heat-layer").first();
    await first.locator(".raster-histogram-summary-select").click();
    await first.locator("svg.raster-histogram-chart").waitFor();
    await first.getByRole("button", {name:"Custom cutoff"}).click();
    await ready();
    prior = await drawn();
    for (let i = 0; i < Number(edits); i++) {
        await measure("single", first.locator('.heat-custom input[type="range"]'), i % 2 ? 96 : 3);
    }
    for (let i = 0; i < Number(edits); i++) {
        await measure("minimum", page.locator("#heat-minimum"), i % 2 ? 1 : view.layers.length);
    }
    for (const action of ["overall", "single", "minimum"]) {
        const times = measurements.filter(edit => edit.action === action).map(edit => edit.ms);
        console.log(JSON.stringify({action,initial,viewport:await page.locator("#map").evaluate(n=>[n.clientWidth,n.clientHeight]),
            ...summarize(times)}));
    }
    await page.locator("#toggle-map-inspection-dock").click();
    await bar.locator(".heat-mode-edit").waitFor();
    await bar.locator(".heat-mode-exit").click();
    await page.locator("#heat-mode-bar").waitFor({state:"hidden"});
    const hasVisibleInputs = view.layers.some(layer => layer.visible && layer.opacity > 0);
    await page.waitForFunction(({oldPlan, hasVisibleInputs}) => {
        const tiles = [...document.querySelectorAll("#map img.leaflet-tile-loaded")].filter(tile =>
            tile.src.includes("/api/map-rendering/plans/") && !tile.closest("[hidden]"));
        return tiles.every(tile => !tile.src.includes(oldPlan)) && (hasVisibleInputs ? tiles.length > 0 : tiles.length === 0);
    }, {oldPlan: prior.plan, hasVisibleInputs});
} finally { await browser.close(); }

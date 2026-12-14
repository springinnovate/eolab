import assert from "node:assert/strict";
import test from "node:test";

import {
  applyRenderingDiagnosticsViewModel,
  buildRenderingDiagnosticsViewModel,
  buildUnavailableRenderingDiagnosticsViewModel,
  formatDiagnosticBytes,
  formatDiagnosticSeconds,
  formatDiagnosticUptime,
  loadRenderingDiagnostics,
  parseRenderingDiagnostics,
  RENDERING_DIAGNOSTICS_COLLAPSED_POLL_MILLISECONDS,
  RENDERING_DIAGNOSTICS_EXPANDED_POLL_MILLISECONDS,
  RenderingDiagnosticsPoller,
} from "../src/rendering-diagnostics.js";

const READY_DIAGNOSTICS_DOCUMENT = {
  state: "ready",
  observedAt: "2026-08-21T20:15:30Z",
  metrics: {
    queue: {
      observedAt: "2026-08-21T20:15:34Z",
      startedAt: "2026-08-21T19:00:00Z",
      running: 0, waiting: 0, capacity: 64, dropped: 0,
      latestRenderSeconds: 0.61, slowRenderSeconds: null,
    },
    heap: {
      usedBytes: 768 * 1024 ** 2,
      committedBytes: 2 * 1024 ** 3,
      maxBytes: 4 * 1024 ** 3,
      usedPercent: 18.75,
    },
    cpu: { processLoadPercent: 21.34 },
    garbageCollection: { count: 13, seconds: 0.238 },
    threads: { live: 44 },
    uptimeSeconds: 93780,
    requests: {
      activeGetMap: 2,
      concurrencyLimit: 4,
      completedGetMap: 1234,
      latestGetMapSeconds: 0.842,
      recentGetMapFailures: 2,
      recentWindowSize: 67,
    },
  },
};

test("rendering diagnostics parser keeps only its browser-safe contract", () => {
  const diagnostics = parseRenderingDiagnostics({
    ...READY_DIAGNOSTICS_DOCUMENT,
    internalUrl: "http://geoserver:8080/geoserver",
    metrics: {
      ...READY_DIAGNOSTICS_DOCUMENT.metrics,
      exceptionMessage: "secret upstream detail",
    },
  });

  assert.deepEqual(diagnostics, READY_DIAGNOSTICS_DOCUMENT);
  assert.equal(Object.hasOwn(diagnostics, "internalUrl"), false);
  assert.equal(Object.hasOwn(diagnostics.metrics, "exceptionMessage"), false);
});

test("rendering diagnostics parser accepts the unavailable variant", () => {
  assert.deepEqual(
    parseRenderingDiagnostics({
      state: "unavailable",
      observedAt: "2026-08-21T20:15:30+00:00",
      metrics: null,
    }),
    {
      state: "unavailable",
      observedAt: "2026-08-21T20:15:30+00:00",
      metrics: null,
    },
  );
});

test("rendering diagnostics parser rejects malformed or partial metrics", () => {
  const invalidDocuments = [
    sample({ waiting: 1 }),
    sample({ waiting: 0 }, "queued"),
    sample({ waiting: 65 }),
    sample({ running: 5 }),
    sample({ dropped: -1 }),
    sample({ observedAt: "yesterday" }),
    sample({ slowRenderSeconds: 2 }, "pressure"),
    sample({ latestRenderSeconds: -1 }),
    { ...READY_DIAGNOSTICS_DOCUMENT, state: "warming" },
    { ...READY_DIAGNOSTICS_DOCUMENT, observedAt: "yesterday" },
    {
      ...READY_DIAGNOSTICS_DOCUMENT,
      state: "unavailable",
    },
    { ...READY_DIAGNOSTICS_DOCUMENT, metrics: null },
    {
      ...READY_DIAGNOSTICS_DOCUMENT,
      metrics: {
        ...READY_DIAGNOSTICS_DOCUMENT.metrics,
        cpu: { processLoadPercent: NaN },
      },
    },
    {
      ...READY_DIAGNOSTICS_DOCUMENT,
      metrics: {
        ...READY_DIAGNOSTICS_DOCUMENT.metrics,
        heap: {
          ...READY_DIAGNOSTICS_DOCUMENT.metrics.heap,
          usedBytes: 0.5,
        },
      },
    },
    {
      ...READY_DIAGNOSTICS_DOCUMENT,
      metrics: {
        ...READY_DIAGNOSTICS_DOCUMENT.metrics,
        heap: {
          usedBytes: 4 * 1024 ** 3,
          committedBytes: 2 * 1024 ** 3,
          maxBytes: 1024 ** 3,
          usedPercent: 100,
        },
      },
    },
    {
      ...READY_DIAGNOSTICS_DOCUMENT,
      metrics: {
        ...READY_DIAGNOSTICS_DOCUMENT.metrics,
        requests: {
          ...READY_DIAGNOSTICS_DOCUMENT.metrics.requests,
          recentGetMapFailures: 2,
          recentWindowSize: 1,
        },
      },
    },
    {
      ...READY_DIAGNOSTICS_DOCUMENT,
      metrics: {
        ...READY_DIAGNOSTICS_DOCUMENT.metrics,
        requests: {
          ...READY_DIAGNOSTICS_DOCUMENT.metrics.requests,
          completedGetMap: Number.MAX_SAFE_INTEGER + 1,
        },
      },
    },
  ];

  for (const document of invalidDocuments) {
    assert.throws(() => parseRenderingDiagnostics(document));
  }
});

test("loadRenderingDiagnostics requests and validates the safe summary", async () => {
  const abortController = new AbortController();
  const requests = [];
  const diagnostics = await loadRenderingDiagnostics(
    abortController.signal,
    async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify(READY_DIAGNOSTICS_DOCUMENT), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  );

  assert.deepEqual(diagnostics, READY_DIAGNOSTICS_DOCUMENT);
  assert.deepEqual(requests, [
    {
      url: "/api/rendering/diagnostics",
      options: {
        headers: { Accept: "application/json" },
        signal: abortController.signal,
      },
    },
  ]);
});

test("loadRenderingDiagnostics rejects unavailable and malformed responses", async () => {
  const abortController = new AbortController();
  await assert.rejects(
    loadRenderingDiagnostics(
      abortController.signal,
      async () => new Response("", { status: 503 }),
    ),
    /returned 503/,
  );
  await assert.rejects(
    loadRenderingDiagnostics(
      abortController.signal,
      async () => new Response(JSON.stringify({ state: "ready" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
});

/**
 * Sample one queue while keeping unrelated WMS callers and JVM readings fixed.
 * @param {object} queue Fields changed on this poll.
 * @param {string} state Server classification.
 * @return {object} Browser response fixture.
 */
function sample(queue, state = "ready") {
  return {
    ...READY_DIAGNOSTICS_DOCUMENT,
    state,
    metrics: {
      ...READY_DIAGNOSTICS_DOCUMENT.metrics,
      queue: { ...READY_DIAGNOSTICS_DOCUMENT.metrics.queue, ...queue },
    },
  };
}

test("only pressure, downtime and unknown status appear below the closed bar", () => {
  const full = sample({ waiting: 64, running: 4, slowRenderSeconds: 2.001 }, "pressure");
  const model = buildRenderingDiagnosticsViewModel(parseRenderingDiagnostics(full), 3);
  assert.equal(model.statusText, "Queue full · 3 map requests dropped · Slow render (2.01 s)");
  assert.equal(model.notice, "Map rendering queue full · 3 map requests dropped · Slow render (2.01 s)");
  assert.equal(model.values.dropped, "3");
  assert.equal(model.values.queue, "64 of 64 waiting · 4 of 4 slots in use");
  assert.equal(model.waiting, "64/64");
  assert.match(model.signal, /status-pressure/);
  for (const [state, text] of [["down", "GeoServer is down"], ["unavailable", "Rendering status unknown"]]) {
    const unavailable = buildRenderingDiagnosticsViewModel(parseRenderingDiagnostics({
      state, observedAt: READY_DIAGNOSTICS_DOCUMENT.observedAt, metrics: null,
    }));
    assert.equal(unavailable.notice, text);
    assert.equal(unavailable.values.heap, "—");
    assert.equal(unavailable.observedAtVerb, "Checked");
  }
  for (const state of ["ready", "queued", "high_heap"]) {
    const view = buildRenderingDiagnosticsViewModel(sample({ waiting: state === "queued" ? 12 : 0 }, state));
    assert.equal(view.notice, "");
  }
});

test("volume shades the dot without treating an ordinary render as pressure", () => {
  const idle = buildRenderingDiagnosticsViewModel(READY_DIAGNOSTICS_DOCUMENT);
  assert.equal(idle.ready, true);
  assert.equal(idle.signal, "var(--status-success)");
  const active = buildRenderingDiagnosticsViewModel(sample({ running: 2, capacity: 0 }));
  assert.equal(active.running, "2");
  assert.equal(active.ready, false);
  assert.equal(active.notice, "");
  assert.equal(active.signal, idle.signal);
  const queued = buildRenderingDiagnosticsViewModel(sample({ waiting: 63, running: 2 }, "queued"));
  assert.match(queued.signal, /max-orange\) 100%/);
  assert.equal(queued.heapPercent, "19%");
});

test("rendering diagnostics view model names units and metric origins", () => {
  const viewModel = buildRenderingDiagnosticsViewModel(READY_DIAGNOSTICS_DOCUMENT);
  assert.equal(viewModel.observedAtText, "2026-08-21 20:15:30 UTC");
  assert.equal(viewModel.observedAtVerb, "Queue checked 2026-08-21 20:15:34 UTC · JVM sampled");
  assert.deepEqual(viewModel.values, {
    queue: "0 of 64 waiting · 0 of 4 slots in use",
    latest: "0.61 s without queue time",
    dropped: "—",
    heap: "768 MiB used / 2 GiB committed / 4 GiB max (18.8%)",
    cpu: "21.3%",
    requests: "2 active · render limit 4 · 1,234 completed",
    latestGetMap: "842 ms",
    failures: "2 / 67 recent GetMaps",
    garbageCollection: "13 collections · 238 ms total",
    threads: "44 live",
    uptime: "1 d 2 h",
  });
});

test("diagnostics clear stale values and only announce changes to causes", () => {
  const elements = createDiagnosticsElements();
  const apply = model => applyRenderingDiagnosticsViewModel(elements, model);
  const ready = buildRenderingDiagnosticsViewModel(READY_DIAGNOSTICS_DOCUMENT);
  apply(ready);
  assert.equal(elements.ready.hidden, false);
  assert.equal(elements.notice.hidden, true);
  assert.equal(elements.stateAnnouncement.textContent, "Rendering ready");
  assert.equal(elements.values.heap.textContent, ready.values.heap);
  assert.equal(elements.observedAt.dateTime, ready.observedAt);

  for (const duration of [2.35, 3.15]) {
    apply(buildRenderingDiagnosticsViewModel(sample({ slowRenderSeconds: duration }, "pressure")));
    assert.equal(elements.notice.hidden, false);
    assert.equal(elements.notice.textContent, "Slow render (" + duration + " s)");
  }
  assert.equal(elements.stateAnnouncement.writes, 2);
  apply(buildUnavailableRenderingDiagnosticsViewModel());
  assert.equal(elements.notice.textContent, "Rendering status unknown");
  assert.equal(elements.region.dataset.rendering, "unavailable");
  assert.equal(elements.numbers.hidden, true);
  assert.equal(elements.values.heap.textContent, "—");
  assert.equal(elements.heapFill.style.width, "0%");
  assert.equal(elements.observed.hidden, true);
  assert.equal(elements.observedAt.textContent, "");
  assert.equal(Object.hasOwn(elements.observedAt, "dateTime"), false);
  apply(ready);
  assert.equal(elements.notice.hidden, true);
  assert.equal(elements.numbers.hidden, false);
  assert.equal(elements.stateAnnouncement.textContent, "Rendering ready");

  apply(buildRenderingDiagnosticsViewModel(sample({ waiting: 1, running: 4 }, "queued")));
  assert.equal(elements.stateAnnouncement.textContent, "Map requests are waiting");
  const waitingWrites = elements.stateAnnouncement.writes;
  for (const running of [4, 2]) {
    apply(buildRenderingDiagnosticsViewModel(sample({ running })));
    assert.equal(elements.ready.hidden, true);
    assert.equal(elements.stateAnnouncement.textContent, "Map rendering in progress");
  }
  assert.equal(elements.stateAnnouncement.writes, waitingWrites + 1);
  apply(ready);
  assert.equal(elements.stateAnnouncement.textContent, "Rendering ready");
  assert.equal(elements.stateAnnouncement.writes, waitingWrites + 2);
});

test("diagnostic formatters always show explicit units", () => {
  assert.equal(formatDiagnosticBytes(0), "0 B");
  assert.equal(formatDiagnosticBytes(1024), "1 KiB");
  assert.equal(formatDiagnosticBytes(1536), "1.5 KiB");
  assert.equal(formatDiagnosticBytes(4 * 1024 ** 3), "4 GiB");

  assert.equal(formatDiagnosticSeconds(0.0005), "0.5 ms");
  assert.equal(formatDiagnosticSeconds(0.842), "842 ms");
  assert.equal(formatDiagnosticSeconds(1.425), "1.43 s");
  assert.equal(formatDiagnosticSeconds(60), "1 min");
  assert.equal(formatDiagnosticSeconds(61.5), "1 min 1.5 s");

  assert.equal(formatDiagnosticUptime(45), "45 s");
  assert.equal(formatDiagnosticUptime(125), "2 min 5 s");
  assert.equal(formatDiagnosticUptime(7380), "2 h 3 min");
  assert.equal(formatDiagnosticUptime(93780), "1 d 2 h");
});

test("poll on load, report new drops once, then return to idle after recovery", async () => {
  const clock = createFakeClock();
  const drops = [];
  const samples = [sample({ dropped: 10 }), sample({ dropped: 10, running: 2 }),
    sample({ dropped: 13 }), sample({ dropped: 13 }),
    sample({ startedAt: "2026-08-21T20:14:30Z", dropped: 1 })];
  const poller = new RenderingDiagnosticsPoller(
    async () => samples.shift(),
    (_, count) => drops.push(count),
    () => assert.fail("Expected a sample"), { clock },
  );
  const mode = { pageVisible: true, expanded: false };
  poller.setMode(mode);
  await flushPromises();
  poller.setMode({ ...mode, loading: true });
  await flushPromises();
  assert.equal(clock.nextTimerAt(), 1000);
  poller.setMode(mode);
  await flushPromises();
  assert.equal(clock.nextTimerAt(), 1000);
  clock.advanceTo(1000);
  await flushPromises();
  assert.equal(clock.nextTimerAt(), 16000);
  clock.advanceTo(16000);
  await flushPromises();
  assert.deepEqual(drops, [null, 0, 3, 0, null]);
  poller.stop();
});

test("a stalled poll clears old readings and continues checking while collapsed", async () => {
  const clock = createFakeClock();
  let failures = 0;
  const poller = new RenderingDiagnosticsPoller(
    signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    () => assert.fail("Expected the request to time out"), () => failures++, { clock },
  );
  poller.setMode({ pageVisible: true, expanded: false });
  clock.advanceTo(5000);
  await flushPromises();
  assert.equal(failures, 1);
  assert.equal(clock.nextTimerAt(), 6000);
  poller.stop();
});

test("diagnostics poll immediately, slowly while collapsed, and quickly while open", async () => {
  const clock = createFakeClock();
  const requests = [];
  const results = [];
  const poller = new RenderingDiagnosticsPoller(
    async (signal) => {
      requests.push(signal);
      return READY_DIAGNOSTICS_DOCUMENT;
    },
    (diagnostics) => results.push(diagnostics),
    () => assert.fail("Unexpected unavailable state"),
    { clock },
  );

  poller.setMode({ pageVisible: true, expanded: false });
  await flushPromises();
  assert.equal(requests.length, 1);
  assert.equal(results.length, 1);
  assert.equal(
    clock.nextTimerAt(),
    RENDERING_DIAGNOSTICS_COLLAPSED_POLL_MILLISECONDS,
  );

  clock.advanceTo(RENDERING_DIAGNOSTICS_COLLAPSED_POLL_MILLISECONDS);
  await flushPromises();
  assert.equal(requests.length, 2);

  poller.setMode({ pageVisible: true, expanded: true });
  await flushPromises();
  assert.equal(requests.length, 3);
  assert.equal(clock.nextTimerAt() - clock.time, 1000);
  assert.equal(
    clock.nextTimerAt(),
    RENDERING_DIAGNOSTICS_COLLAPSED_POLL_MILLISECONDS +
      RENDERING_DIAGNOSTICS_EXPANDED_POLL_MILLISECONDS,
  );
});

test("hidden diagnostics abort work and refresh once visible again", async () => {
  const requests = [];
  const results = [];
  const resolvers = [];
  const poller = new RenderingDiagnosticsPoller(
    (signal) => new Promise((resolve) => {
      requests.push(signal);
      resolvers.push(resolve);
    }),
    (diagnostics) => results.push(diagnostics),
    () => assert.fail("Unexpected unavailable state"),
  );

  poller.setMode({ pageVisible: true, expanded: true });
  poller.setMode({ pageVisible: false, expanded: true });
  assert.equal(requests[0].aborted, true);
  poller.setMode({ pageVisible: true, expanded: true });
  assert.equal(requests.length, 1);

  resolvers[0](READY_DIAGNOSTICS_DOCUMENT);
  await flushPromises();
  assert.deepEqual(results, []);
  assert.equal(requests.length, 2);

  poller.stop();
  assert.equal(requests[1].aborted, true);
});

test("opening diagnostics reuses an in-flight current request", async () => {
  const requests = [];
  const resolvers = [];
  const results = [];
  const poller = new RenderingDiagnosticsPoller(
    (signal) => new Promise((resolve) => {
      requests.push(signal);
      resolvers.push(resolve);
    }),
    (diagnostics) => results.push(diagnostics),
    () => assert.fail("Unexpected unavailable state"),
  );

  poller.setMode({ pageVisible: true, expanded: false });
  poller.setMode({ pageVisible: true, expanded: true });
  assert.equal(requests.length, 1);

  resolvers[0](READY_DIAGNOSTICS_DOCUMENT);
  await flushPromises();
  assert.equal(results.length, 1);
  assert.equal(requests.length, 1);
  poller.stop();
});

test("diagnostics report request failures and continue polling", async () => {
  const clock = createFakeClock();
  let unavailableCount = 0;
  const poller = new RenderingDiagnosticsPoller(
    async () => {
      throw new Error("metrics unavailable");
    },
    () => assert.fail("Unexpected diagnostics"),
    () => {
      unavailableCount += 1;
    },
    { clock },
  );

  poller.setMode({ pageVisible: true, expanded: true });
  await flushPromises();
  assert.equal(unavailableCount, 1);
  assert.equal(
    clock.nextTimerAt(),
    RENDERING_DIAGNOSTICS_EXPANDED_POLL_MILLISECONDS,
  );
});

function createFakeClock() {
  return {
    time: 0,
    nextTimerId: 1,
    timers: new Map(),
    setTimeout(callback, delay) {
      const timerId = this.nextTimerId++;
      this.timers.set(timerId, { callback, at: this.time + delay });
      return timerId;
    },
    clearTimeout(timerId) {
      this.timers.delete(timerId);
    },
    advanceTo(time) {
      this.time = time;
      for (const [timerId, timer] of this.timers) {
        if (timer.at <= time) {
          this.timers.delete(timerId);
          timer.callback();
        }
      }
    },
    nextTimerAt() {
      return Math.min(...[...this.timers.values()].map(({ at }) => at));
    },
  };
}

function createDiagnosticsElements() {
  const element = () => ({
    textContent: "",
    parentElement: { classList: { toggle() {} } },
    hidden: false,
    removeAttribute(name) { delete this[name === "datetime" ? "dateTime" : name]; },
  });
  return {
    region: { dataset: {}, style: { setProperty() {} } },
    stateText: element(), notice: element(), numbers: element(), grid: element(),
    resources: element(), noReading: element(), ready: element(), slots: element(),
    running: element(), waiting: element(), heapPercent: element(), heapFill: { style: {} },
    stateAnnouncement: {
      writes: 0,
      get textContent() { return this.text; },
      set textContent(value) { this.writes++; this.text = value; },
    },
    observed: element(), observedVerb: element(), observedAt: element(),
    values: {
      heap: element(), cpu: element(), requests: element(), latestGetMap: element(),
      failures: element(), queue: element(), latest: element(), dropped: element(),
      garbageCollection: element(), threads: element(), uptime: element(),
    },
  };
}

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

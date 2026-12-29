import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const runningStatus = { state: "running", events: [], total: 2, done: 0 };
const routes = (app) => app.fetchCalls.map((c) => c.path);
const statusCalls = (app) => routes(app).filter((r) => r === "status").length;

test("hiding the page pauses the 850ms import poll and resuming refreshes once without duplicate timers", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const before = statusCalls(app);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(app.activeIntervals(), 0);
    await app.advance(3000);
    assert.equal(statusCalls(app), before);
    assert.equal(routes(app).includes("cancel"), false);

    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
    // Duplicate visibility/focus events must not create a second interval.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    app.dispatchWindow("focus", {});
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    await app.advance(850);
    assert.equal(statusCalls(app), before + 2);
  } finally { await app.cleanup(); }
});

test("browser visibilitychange pauses and resumes polling too", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    app.setDocumentHidden(true);
    assert.equal(app.activeIntervals(), 0);
    const before = statusCalls(app);
    await app.advance(2000);
    assert.equal(statusCalls(app), before);
    app.setDocumentHidden(false);
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("hiding the page pauses the 1200ms OAuth poll and resuming refreshes OAuth state", async () => {
  const app = await loadGuiApp();
  try {
    app.click("oauthStart");
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const before = routes(app).filter((r) => r === "oauth/status").length;
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    assert.equal(app.activeIntervals(), 0);
    await app.advance(3000);
    assert.equal(routes(app).filter((r) => r === "oauth/status").length, before);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(routes(app).filter((r) => r === "oauth/status").length, before + 1);
    assert.equal(app.activeIntervals(), 1);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("a slow in-flight status request does not start polling while hidden and is not cancelled", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let blocked = false;
  const app = await loadGuiApp({
    responses: { status: runningStatus },
    fetch: async (path) => {
      if (path === "status" && blocked) {
        await gate;
        return { ...runningStatus, __status: 200 };
      }
      return undefined;
    },
  });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    blocked = true;
    const before = statusCalls(app);
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    // A second tick while the first request is still pending must not re-enter status().
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    release();
    await app.flush();
    assert.equal(app.activeIntervals(), 0);
    assert.equal(routes(app).includes("cancel"), false);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    blocked = false;
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("visibility events preserve lastSeq and do not replay already shown events", async () => {
  const events = [{ seq: 1, state: "added", line: 1, email: "a***@example.com" }];
  const app = await loadGuiApp({ responses: { status: { state: "running", events, total: 2, done: 1 } } });
  try {
    await app.advance(0);
    const count = app.element("events").children.length;
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(app.element("events").children.length, count);
  } finally { await app.cleanup(); }
});

test("a failed status query keeps the last confirmed running state and retries with backoff", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    const before = statusCalls(app);
    // Service starts refusing.
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    // The fast poll stops (no hammering) but the unknown state must be
    // retried: at base delay 2000ms after the first failure.
    assert.equal(app.activeIntervals(), 0);
    await app.advance(1999);
    assert.equal(statusCalls(app), before + 1);
    await app.advance(1);
    assert.equal(statusCalls(app), before + 2);
    // No /api/cancel is fired by the failure path.
    assert.equal(routes(app).includes("cancel"), false);
  } finally { await app.cleanup(); }
});

test("repeated status failures back off and never treat failure as task-not-running", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    const before = statusCalls(app);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);                    // failure #1 -> retry at +2000
    await app.advance(2000);                   // failure #2 -> retry at +4000
    const afterTwo = statusCalls(app);
    assert.equal(afterTwo, before + 2);
    await app.advance(3999);                   // still waiting (4000ms backoff)
    assert.equal(statusCalls(app), afterTwo);
    await app.advance(1);                      // failure #3 -> retry at +8000
    assert.equal(statusCalls(app), afterTwo + 1);
    await app.advance(8000);
    assert.equal(statusCalls(app), afterTwo + 2);
  } finally { await app.cleanup(); }
});

test("after status failures the service recovers and the 850ms poll resumes", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    const before = statusCalls(app);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);                    // failure #1
    app.setResponse("status", runningStatus);  // service comes back
    await app.advance(2000);                   // retry succeeds
    assert.equal(app.activeIntervals(), 1);    // fast poll re-established
    await app.advance(850);
    assert.equal(statusCalls(app), before + 3);
  } finally { await app.cleanup(); }
});

test("a task finishing while hidden is recognized on resume without replaying events", async () => {
  const events = [{ seq: 1, state: "added", line: 1, email: "a***@example.com" }];
  const running = { state: "running", events, total: 1, done: 1 };
  const done = { state: "completed", events, total: 1, done: 1, result: { added: 1, failed: 0 } };
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.equal(app.element("events").children.length, 1);
    app.setResponse("status", done);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
    await app.advance(5000);
    // While hidden nothing polls and the completion is not missed: on
    // resume the immediate refresh must see "completed".
    const whileHidden = statusCalls(app);
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), whileHidden + 1);
    assert.match(app.element("progressCaption").textContent, /已完成/);
    assert.equal(app.element("events").children.length, 1); // no replay
  } finally { await app.cleanup(); }
});

test("a page opened hidden by the bootstrap (?vis=0) does not poll until shown", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    // The boot status() query still runs once (pool/busy restore needs it),
    // but no 850ms poll may start and no further queries happen while hidden.
    const boot = statusCalls(app);
    assert.ok(boot <= 1, "at most one boot query");
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    assert.equal(statusCalls(app), boot);
    // The host says the reader came back: now refresh once and resume.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(0);
    assert.equal(statusCalls(app), boot + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("bootstrap visible (?vis=1) polls normally at start", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=1" });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    assert.ok(statusCalls(app) >= 1);
  } finally { await app.cleanup(); }
});

test("host hidden with the browser tab hidden: order cannot mark the page visible wrongly", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus }, locationSearch: "?vis=0" });
  try {
    // Host already hidden, browser tab hidden too.
    app.setDocumentHidden(true);
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    // Host says visible while the browser tab is still hidden: still paused.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    // Only when the tab comes back does polling resume.
    app.setDocumentHidden(false);
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("document hidden while host visible pauses; either one hidden wins", async () => {
  const app = await loadGuiApp({ responses: { status: runningStatus } });
  try {
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
    app.setDocumentHidden(true);
    assert.equal(app.activeIntervals(), 0);
    // Host event must not override the browser-hidden state.
    app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
    await app.advance(3000);
    assert.equal(app.activeIntervals(), 0);
    app.setDocumentHidden(false);
    await app.advance(0);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("repeated resume events during a slow request never overlap status queries", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let blocked = false;
  const app = await loadGuiApp({
    responses: { status: runningStatus },
    fetch: async (path) => {
      if (path === "status" && blocked) { await gate; return { ...runningStatus, __status: 200 }; }
      return undefined;
    },
  });
  try {
    await app.advance(0);
    blocked = true;
    const before = statusCalls(app);
    await app.advance(850);                    // in-flight request #before+1
    assert.equal(statusCalls(app), before + 1);
    // Hide and resume repeatedly while the request is still pending.
    for (let i = 0; i < 4; i++) {
      app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: false } });
      app.dispatchMessage({ magpie: 1, event: "visibility", data: { visible: true } });
      await app.advance(0);
      assert.equal(statusCalls(app), before + 1, "iteration " + i);
    }
    release();
    await app.flush();
    await app.advance(0);
    assert.equal(statusCalls(app), before + 1);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const busyMessages = (app) => app.posted.filter((m) => m.data?.method === "busy").map((m) => m.data);
const busyValues = (app) => busyMessages(app).map((m) => m.params.busy);
const statusCalls = (app) => app.fetchCalls.filter((c) => c.path === "status").length;
const running = { state: "running", events: [], total: 2, done: 0 };

test("busy starts when the page sees a running import and clears on completion", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyMessages(app).map((m) => [m.magpie, m.method, m.params.busy]), [[1, "busy", true]]);
    app.setResponse("status", { state: "completed", events: [], total: 2, done: 2, result: { added: 2, failed: 0 } });
    await app.advance(850);
    assert.deepEqual(busyMessages(app).map((m) => m.params.busy), [true, false]);
    // Further non-running polls must not spam another busy=false.
    app.click("refreshAccounts");
    await app.advance(0);
    assert.equal(busyMessages(app).length, 2);
  } finally { await app.cleanup(); }
});

test("busy clears on canceled and error terminal states", async () => {
  for (const state of ["canceled", "error"]) {
    const app = await loadGuiApp({ responses: { status: running } });
    try {
      await app.advance(0);
      app.setResponse("status", { state, events: [], total: 2, done: 1, message: "stopped" });
      await app.advance(850);
      assert.deepEqual(busyMessages(app).map((m) => m.params.busy), [true, false], state);
    } finally { await app.cleanup(); }
  }
});

test("busy clears after requesting cancel", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    app.click("cancelButton");
    await app.flush();
    assert.equal(app.fetchCalls.some((c) => c.path === "cancel"), true);
    assert.deepEqual(busyValues(app), [true, false]);
  } finally { await app.cleanup(); }
});

test("a failed status query keeps host busy when the last confirmed state was running", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    assert.equal(statusCalls(app), 2);
    // The failure is "unknown", not "not running": no busy=false is posted.
    assert.deepEqual(busyValues(app), [true]);
  } finally { await app.cleanup(); }
});

test("a failed status query never sets busy when no running task was confirmed", async () => {
  const app = await loadGuiApp({ responses: { status: { __status: 500, error: "boom" } } });
  try {
    await app.advance(0);
    assert.equal(statusCalls(app), 1);
    assert.deepEqual(busyValues(app), []);
    await app.advance(2000); // the retry fails too
    assert.equal(statusCalls(app), 2);
    assert.deepEqual(busyValues(app), []);
  } finally { await app.cleanup(); }
});

test("confirmed terminal states do not post a busy hint", async () => {
  for (const state of ["idle", "completed", "canceled", "error"]) {
    const app = await loadGuiApp({
      responses: { status: { state, events: [], total: 1, done: 1, result: { added: 1, failed: 0 }, message: "stopped" } },
    });
    try {
      await app.advance(0);
      assert.deepEqual(busyValues(app), [], state);
    } finally { await app.cleanup(); }
  }
});

test("a failed status query after a confirmed idle state keeps busy false", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    // Confirmed idle clears busy. The idle early-return leaves the existing
    // poll interval active, so the next poll can still fail.
    app.setResponse("status", { state: "idle", events: [], total: 0, done: 0 });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    const before = statusCalls(app);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    assert.equal(statusCalls(app), before + 1);
    assert.deepEqual(busyValues(app), [true, false]);
  } finally { await app.cleanup(); }
});

test("a failed status query after cancel keeps busy false until a confirmed running state", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    app.click("cancelButton");
    await app.flush();
    assert.deepEqual(busyValues(app), [true, false]);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);
    assert.deepEqual(busyValues(app), [true, false]);
    app.setResponse("status", running);
    await app.advance(2000);
    assert.deepEqual(busyValues(app), [true, false, true]);
  } finally { await app.cleanup(); }
});

test("a successful terminal status after failures clears busy", async () => {
  for (const state of ["completed", "idle", "canceled", "error"]) {
    const app = await loadGuiApp({ responses: { status: running } });
    try {
      await app.advance(0);
      assert.deepEqual(busyValues(app), [true], state);
      app.setResponse("status", { __status: 500, error: "boom" });
      await app.advance(850);
      assert.deepEqual(busyValues(app), [true], state);
      app.setResponse("status", { state, events: [], total: 2, done: 1, result: { added: 1, failed: 0 }, message: "stopped" });
      await app.advance(2000);
      assert.deepEqual(busyValues(app), [true, false], state);
    } finally { await app.cleanup(); }
  }
});

test("a later successful running status after failures sets busy", async () => {
  const app = await loadGuiApp({ responses: { status: { __status: 500, error: "boom" } } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), []);
    app.setResponse("status", running);
    await app.advance(2000);
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.activeIntervals(), 1);
  } finally { await app.cleanup(); }
});

test("consecutive status failures keep the last confirmed busy state without duplicate messages", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { __status: 500, error: "boom" });
    await app.advance(850);    // failure #1 -> retry at +2000
    await app.advance(2000);   // failure #2 -> retry at +4000
    await app.advance(4000);   // failure #3 -> retry at +8000
    await app.advance(8000);   // failure #4 -> retry at +16000
    await app.advance(16000);  // failure #5 -> retry capped at +16000
    assert.equal(statusCalls(app), 6);
    assert.deepEqual(busyValues(app), [true]);
  } finally { await app.cleanup(); }
});

test("reloading the page while the server task runs restores busy, and no parent is safe", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.equal(busyMessages(app).length, 1);
    assert.equal(busyMessages(app)[0].params.busy, true);
  } finally { await app.cleanup(); }

  const app2 = await loadGuiApp({ responses: { status: running }, selfParent: true });
  try {
    await app2.advance(0);
    assert.equal(app2.posted.length, 0);
  } finally { await app2.cleanup(); }
});

test("begin sets busy and a failed start clears it", async () => {
  const app = await loadGuiApp({
    responses: {
      preview: { count: 1, duplicates: 0, errors: [], rows: [{ line: 1, email: "a***@example.com", format: "standard" }] },
      start: { __status: 422, error: "bad start" },
    },
  });
  try {
    app.element("consent").checked = true;
    app.element("pasteAccounts").value = "a@example.com----pw----SECRET";
    app.click("startButton");
    await app.advance(0);
    assert.equal(busyMessages(app).length, 0);
    assert.match(app.element("notice").textContent, /bad start/);
  } finally { await app.cleanup(); }
});

test("begin keeps busy when the follow-up status query fails", async () => {
  const preview = { count: 1, duplicates: 0, errors: [], rows: [{ line: 1, email: "a***@example.com", format: "standard" }] };
  const app = await loadGuiApp({
    responses: {
      status: { state: "idle", events: [], total: 0, done: 0 },
      preview,
      start: { ok: true },
    },
  });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), []);
    app.setResponse("status", { __status: 500, error: "boom" });
    app.element("consent").checked = true;
    app.element("pasteAccounts").value = "a@example.com----pw----SECRET";
    app.click("startButton");
    await app.advance(0);
    assert.equal(app.fetchCalls.some((c) => c.path === "start"), true);
    // /api/start confirmed the task is running, so the failed status query
    // must not clear the busy hint.
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "completed", events: [], total: 1, done: 1, result: { added: 1, failed: 0 } });
    await app.advance(2000);
    assert.deepEqual(busyValues(app), [true, false]);
  } finally { await app.cleanup(); }
});

test("a malformed HTTP 200 status reply keeps busy when running and a later completed clears it", async () => {
  const app = await loadGuiApp({ responses: { status: running } });
  try {
    await app.advance(0);
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", {});
    await app.advance(850);
    // Invalid shape is "unknown": no busy=false and no stopped notice.
    assert.deepEqual(busyValues(app), [true]);
    assert.equal(app.activeIntervals(), 0);
    assert.doesNotMatch(app.element("notice").textContent, /已停止/);
    assert.match(app.element("notice").textContent, /无效的导入状态响应/);
    await app.advance(2000); // the retry gets the same invalid shape
    assert.deepEqual(busyValues(app), [true]);
    app.setResponse("status", { state: "completed", events: [], total: 2, done: 2, result: { added: 2, failed: 0 } });
    await app.advance(4000); // second retry succeeds
    assert.deepEqual(busyValues(app), [true, false]);
    assert.equal(app.activeIntervals(), 0);
  } finally { await app.cleanup(); }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadGuiApp } from "./helpers/gui-app-harness.mjs";

const OAUTH_URL = "https://auth.openai.com/oauth/authorize?client_id=test&state=abc";
const routes = (app) => app.fetchCalls.map((call) => call.path);

test("url.open posts synchronously in the click handler and success skips the local fallback", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    // The host message must exist before any await resolves.
    assert.equal(app.posted.length, 1);
    const sent = app.posted[0];
    assert.equal(sent.targetOrigin, "*");
    assert.equal(sent.data.magpie, 1);
    assert.equal(sent.data.method, "url.open");
    assert.equal(sent.data.params.url, OAUTH_URL);
    assert.ok(sent.data.id);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
    assert.equal(routes(app).includes("oauth/open"), false);
  } finally { await app.cleanup(); }
});

test("url.open host errors are shown and never fall back to the local opener", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = app.posted[0];
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "magpie.open: only on the reader's click or key in the page" });
    await app.flush();
    assert.match(app.element("notice").textContent, /无法打开授权页面：magpie\.open/);
    assert.equal(routes(app).includes("oauth/open"), false);
  } finally { await app.cleanup(); }
});

test("url.open falls back once when an older Magpie reports no such call", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = app.posted[0];
    app.dispatchMessage({ magpie: 1, id: sent.data.id, error: "No such call: url.open" });
    await app.flush();
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 1);
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open timeout falls back once and ignores a late response", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = app.posted[0];
    assert.equal(routes(app).includes("oauth/open"), false);
    await app.advance(1500);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 1);
    // A late host success cannot trigger a second open.
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.advance(5000);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 1);
    assert.equal(app.posted.length, 1);
  } finally { await app.cleanup(); }
});

test("url.open rejects non-whitelisted URLs before posting or falling back", async () => {
  const app = await loadGuiApp();
  try {
    for (const url of ["https://evil.example.com/oauth", "javascript:alert(1)", "http://auth.openai.com/x", ""]) {
      app.element("oauthUrlInput").value = url;
      app.click("oauthOpen");
    }
    await app.flush();
    assert.equal(app.posted.length, 0);
    assert.equal(routes(app).includes("oauth/open"), false);
    assert.match(app.element("notice").textContent, /仅允许打开官方 OpenAI 授权页面/);
  } finally { await app.cleanup(); }
});

test("url.open does not post when the page has no parent and falls back to the local service", async () => {
  const app = await loadGuiApp();
  try {
    app.window.parent = app.window;
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    await app.flush();
    assert.equal(app.posted.length, 0);
    assert.equal(routes(app).filter((r) => r === "oauth/open").length, 1);
  } finally { await app.cleanup(); }
});

test("url.open ignores responses from another source or with another id", async () => {
  const app = await loadGuiApp();
  try {
    app.element("oauthUrlInput").value = OAUTH_URL;
    app.click("oauthOpen");
    const sent = app.posted[0];
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } }, { postMessage() {} });
    app.dispatchMessage({ magpie: 1, id: "other-id", result: { ok: true } });
    await app.flush();
    assert.equal(routes(app).includes("oauth/open"), false);
    assert.doesNotMatch(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
    app.dispatchMessage({ magpie: 1, id: sent.data.id, result: { ok: true } });
    await app.flush();
    assert.match(app.element("notice").textContent, /已在系统浏览器中打开授权页面/);
  } finally { await app.cleanup(); }
});

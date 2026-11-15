import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

const source = readFileSync("apps/app/public/push-events.js", "utf8");
function worker({ accountId = "one", fail = false, clients = [] as { url: string; navigate: (url: string) => Promise<void>; focus: () => Promise<void> }[] } = {}) {
  const events = new Map<string, (event: unknown) => void>();
  const notifications: unknown[] = [], opened: string[] = [];
  vm.runInNewContext(source, { URL, Date, fetch: async () => { if (fail) throw new Error("offline"); return { ok: true, json: async () => accountId ? { user: { id: accountId } } : null }; }, self: {
    addEventListener: (name: string, listener: (event: unknown) => void) => events.set(name, listener),
    location: { origin: "https://dodotasks.xyz" }, registration: { showNotification: async (...args: unknown[]) => { notifications.push(args); } },
    clients: { matchAll: async () => clients, openWindow: async (url: string) => { opened.push(url); } },
  } });
  return { notifications, opened, async dispatch(name: string, data: unknown) {
    let promise = Promise.resolve();
    events.get(name)!({ data: { json: () => data }, notification: { close() {} }, waitUntil: (p: Promise<void>) => { promise = p; } });
    await promise;
  } };
}
const notice = { title: "Task due", body: "Call home", tag: "dodo-task-one", accountId: "one", url: "https://evil.example", expiresAt: Date.now() + 60000 };
test("push worker displays only fresh notifications belonging to the signed-in account", async () => {
  const active = worker(); await active.dispatch("push", notice);
  assert.equal(active.notifications.length, 1);
  assert.equal(JSON.parse(JSON.stringify(active.notifications))[0][1].data.url, "/");
  for (const options of [{ accountId: "other" }, { accountId: "" }, { fail: true }]) {
    const other = worker(options); await other.dispatch("push", notice); assert.equal(other.notifications.length, 0);
  }
  for (const data of [null, {}, { ...notice, expiresAt: 0 }, { ...notice, body: 1 }]) {
    const invalid = worker(); await invalid.dispatch("push", data); assert.equal(invalid.notifications.length, 0);
  }
});
test("notification clicks focus an existing same-origin window or open Dodo without trusting payload URLs", async () => {
  const calls: string[] = [];
  const existing = worker({ clients: [{ url: "https://dodotasks.xyz/settings", navigate: async url => { calls.push(url); }, focus: async () => { calls.push("focus"); } }] });
  await existing.dispatch("notificationclick", null);
  assert.deepEqual(calls, ["/", "focus"]); assert.equal(existing.opened.length, 0);
  const closed = worker(); await closed.dispatch("notificationclick", null); assert.deepEqual(closed.opened, ["/"]);
});

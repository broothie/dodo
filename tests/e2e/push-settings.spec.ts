import { test, expect } from "./fixtures";
import { pushDevice } from "./push-helpers";

test.use({ serviceWorkers: "allow" });

async function mockPush(page: import("@playwright/test").Page, denied = false) {
  const { subscription } = pushDevice();
  await page.addInitScript(({ subscription, denied }) => {
    let permission: NotificationPermission = denied ? "denied" : "default";
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => permission });
    Object.defineProperty(Notification, "requestPermission", { configurable: true, value: async () => { permission = denied ? "denied" : "granted"; return permission; } });
    function current() {
      if (!localStorage.getItem("test.push.enabled")) return null;
      permission = "granted";
      return { ...subscription, options: {}, toJSON: () => subscription,
        unsubscribe: async () => { localStorage.removeItem("test.push.enabled"); return true; } };
    }
    PushManager.prototype.getSubscription = async () => current() as unknown as PushSubscription;
    PushManager.prototype.subscribe = async () => { localStorage.setItem("test.push.enabled", "yes"); return current() as unknown as PushSubscription; };
  }, { subscription, denied });
  return subscription;
}

test("notifications enable per device, persist a clock-selected reminder time, test delivery, and disable on sign-out", async ({ page, context, account }) => {
  const subscription = await mockPush(page);
  await page.goto("/settings");
  await page.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(page.getByRole("button", { name: "Disable notifications", exact: true })).toBeVisible();
  const time = page.getByRole("button", { name: "Change date-only reminder time", exact: true });
  await expect(time).toContainText("9:00");
  await time.click();
  await page.getByRole("button", { name: "PM", exact: true }).click();
  await page.screenshot({ path: test.info().outputPath("reminder-clock.png") });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(time).toContainText("PM");
  await page.screenshot({ path: test.info().outputPath("notification-settings.png") });
  const headers = { "X-Dodo-Account": account.id, Origin: "http://localhost:8790" };
  const status = async () => (await context.request.post("/api/push/status", { headers, data: { endpoint: subscription.endpoint } })).json();
  expect(await status()).toMatchObject({ enabled: true, dateTime: "21:00", timeZone: "America/Los_Angeles" });
  await page.reload();
  await expect(page.getByRole("button", { name: "Disable notifications", exact: true })).toBeVisible();
  await expect(time).toContainText("PM");
  await time.click();
  await page.getByRole("button", { name: "AM", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await status()).dateTime).toBe("21:00");
  await page.getByRole("button", { name: "Test notification", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Test notification sent");
  await page.getByRole("button", { name: "Disable notifications", exact: true }).click();
  await expect(page.getByRole("button", { name: "Enable notifications", exact: true })).toBeVisible();
  expect((await status()).enabled).toBe(false);
  await page.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(page.getByRole("button", { name: "Disable notifications", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Email", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("test.push.enabled"))).toBeNull();
});

test("notification permission denial leaves subscriptions disabled", async ({ page, context, account }) => {
  const subscription = await mockPush(page, true);
  await page.goto("/settings");
  await expect(page.getByText("Notifications are blocked.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable notifications", exact: true })).toBeDisabled();
  const response = await context.request.post("/api/push/status", { headers: { "X-Dodo-Account": account.id }, data: { endpoint: subscription.endpoint } });
  expect(await response.json()).toMatchObject({ enabled: false });
});

test("real service worker handles a background push and hides notifications after account changes", async ({ page, context, account, browserName }) => {
  test.skip(browserName !== "chromium", "CDP is used only to inject a push; the production handler is real.");
  await page.goto("/settings");
  await expect(page.getByRole("button", { name: "Enable notifications", exact: true })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.register("/sw.js"); await navigator.serviceWorker.ready; });
  await expect.poll(() => context.serviceWorkers().length).toBeGreaterThan(0);
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => {
    const scope = self as unknown as { registration: { showNotification: (...args: unknown[]) => Promise<void> }; shown: unknown[][]; completed: number;
      ExtendableEvent: { prototype: { waitUntil: (this: { type: string }, promise: Promise<unknown>) => void } } };
    scope.shown = [];
    scope.completed = 0;
    scope.registration.showNotification = async (...args) => { scope.shown.push(args); };
    const original = scope.ExtendableEvent.prototype.waitUntil;
    scope.ExtendableEvent.prototype.waitUntil = function(promise) {
      original.call(this, this.type === "push" ? Promise.resolve(promise).finally(() => { scope.completed++; }) : promise);
    };
  });
  const cdp = await context.newCDPSession(page);
  let registrationId = "";
  cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => { registrationId = registrations.find((registration: { scopeURL: string }) => registration.scopeURL === "http://localhost:8790/")?.registrationId ?? registrationId; });
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => registrationId).not.toBe("");
  // Leave the app before injection: no Dodo page timers or React code run.
  await page.goto("about:blank");
  const notice = { title: "Task due", body: "Background reminder", tag: "dodo-test", accountId: account.id, expiresAt: Date.now() + 60000 };
  await cdp.send("ServiceWorker.deliverPushMessage", { origin: "http://localhost:8790", registrationId, data: JSON.stringify(notice) });
  const shown = () => worker.evaluate(() => (self as unknown as { shown: unknown[][] }).shown);
  const completed = () => worker.evaluate(() => (self as unknown as { completed: number }).completed);
  await expect.poll(completed).toBe(1);
  await expect.poll(shown).toHaveLength(1);
  await cdp.send("ServiceWorker.deliverPushMessage", { origin: "http://localhost:8790", registrationId, data: JSON.stringify({ ...notice, accountId: "another-account" }) });
  await expect.poll(completed).toBe(2);
  expect((await context.request.post("/api/auth/sign-out", { headers: { Origin: "http://localhost:8790" }, data: {} })).ok()).toBeTruthy();
  expect(await (await context.request.get("/api/auth/get-session")).json()).toBeNull();
  await cdp.send("ServiceWorker.deliverPushMessage", { origin: "http://localhost:8790", registrationId, data: JSON.stringify(notice) });
  await expect.poll(completed).toBe(3);
  expect((await shown()).length).toBe(1);
  await cdp.detach();
});

test("failed subscription registration can be retried without leaving notifications enabled locally", async ({ page, account }) => {
  await mockPush(page);
  await page.route("**/api/push/subscription", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Notifications temporarily unavailable." }) }));
  await page.goto("/settings");
  await page.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Notifications temporarily unavailable");
  expect(await page.evaluate(() => localStorage.getItem("test.push.enabled"))).toBeNull();
  await page.unroute("**/api/push/subscription");
  await page.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(page.getByRole("button", { name: "Disable notifications", exact: true })).toBeVisible();
});

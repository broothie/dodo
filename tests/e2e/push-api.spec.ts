import { Temporal } from "@js-temporal/polyfill";
import { test, expect, emailCode } from "./fixtures";
import { pushDevice, verifyVapid, type CapturedPush } from "./push-helpers";

test("Worker cron encrypts reminders, cancels changed tasks, retries failures, and isolates subscriptions", async ({ context, account, browser, isMobile, playwright }) => {
  test.skip(!!isMobile, "Worker/D1 coverage is independent of browser viewport.");
  const device = pushDevice();
  const endpoint = device.subscription.endpoint;
  const headers = { Origin: "http://localhost:8790", "X-Dodo-Account": account.id };
  const post = (path: string, data: unknown) => context.request.post(`/api/push/${path}`, { headers, data });
  const enabled = await post("subscription", { ...device.subscription, timeZone: "America/Los_Angeles", dateTime: "09:00" });
  expect(enabled.ok()).toBeTruthy();
  expect(await (await post("status", { endpoint })).json()).toMatchObject({ enabled: true, dateTime: "09:00" });
  const config = await (await context.request.get("/api/push/config", { headers })).json();
  expect(Object.keys(config)).toEqual(["publicKey"]);
  const captured = async (target = endpoint): Promise<CapturedPush[]> => (await (await context.request.get("/__dev/push")).json()).filter((item: CapturedPush) => item.endpoint === target);
  const cron = async (at: number) => {
    const response = await context.request.get(`/__dev/cron?time=${at}`);
    expect(response.ok(), (await response.text()).slice(0, 300)).toBeTruthy();
    expect(response.headers()["content-type"] ?? "").not.toContain("text/html");
  };
  const now = Date.now(), due = now + 120000;
  const original = await account.create({ title: "Encrypted reminder", dueKind: "datetime", dueAt: new Date(due).toISOString(), timeZone: "America/Los_Angeles" });
  await cron(due - 1);
  expect(await captured()).toHaveLength(0);
  await Promise.all([cron(due + 1), cron(due + 1)]);
  expect(await captured()).toHaveLength(1);
  const [first] = await captured();
  expect(device.decrypt(first.body)).toMatchObject({ title: "Task due", body: original.title, taskId: original.id, accountId: account.id, url: "/" });
  expect(Buffer.from(first.body, "base64").length).toBe(4096);
  expect(Buffer.from(first.body, "base64").includes(Buffer.from(original.title))).toBe(false);
  expect(first.headers["content-encoding"]).toBe("aes128gcm");
  expect(verifyVapid(first.headers.authorization, config.publicKey)).toBe(true);
  await cron(due + 2);
  expect(await captured()).toHaveLength(1);
  // Use the RxDB protocol for rescheduling; it must share the REST trigger path.
  const pulled = await (await context.request.get("/api/sync/pull", { headers })).json();
  const assumed = pulled.documents.find((task: { id: string }) => task.id === original.id);
  expect((await context.request.post("/api/sync/push", { headers, data: [{ assumedMasterState: assumed,
    newDocumentState: { ...assumed, dueAt: new Date(due + 240000).toISOString(), revision: crypto.randomUUID() } }] })).ok()).toBeTruthy();
  await cron(due + 120000); expect(await captured()).toHaveLength(1);
  await cron(due + 240001); expect(await captured()).toHaveLength(2);

  const canceledAt = due + 360000;
  const completed = await account.create({ title: "Completed", dueKind: "datetime", dueAt: new Date(canceledAt).toISOString(), timeZone: "UTC" });
  const deleted = await account.create({ title: "Deleted", dueKind: "datetime", dueAt: new Date(canceledAt).toISOString(), timeZone: "UTC" });
  await context.request.patch(`/api/tasks/${completed.id}`, { headers, data: { completedAt: new Date().toISOString() } });
  await context.request.delete(`/api/tasks/${deleted.id}`, { headers });
  await cron(canceledAt + 1); expect(await captured()).toHaveLength(2);
  await context.request.post(`/api/tasks/${deleted.id}/restore`, { headers });
  await cron(canceledAt + 2); expect(await captured()).toHaveLength(3);
  // Undo/rescheduling cannot resend an already delivered deadline.
  await context.request.delete(`/api/tasks/${deleted.id}`, { headers });
  await cron(canceledAt + 3);
  await context.request.post(`/api/tasks/${deleted.id}/restore`, { headers });
  await cron(canceledAt + 4); expect(await captured()).toHaveLength(3);

  const retryAt = due + 600000;
  await account.create({ title: "Retry me", dueKind: "datetime", dueAt: new Date(retryAt).toISOString(), timeZone: "UTC" });
  await context.request.put("/__dev/push", { data: { endpoint, responses: [
    { status: 503, retryAfter: "180" }, { status: 429, retryAfter: "60" },
    { status: 302, location: "http://localhost:8790/api/auth/get-session" }, { disconnect: true }, { status: 201 },
  ] } });
  await cron(retryAt); expect(await captured()).toHaveLength(4);
  await cron(retryAt + 60000); expect(await captured()).toHaveLength(4);
  await cron(retryAt + 180000); expect(await captured()).toHaveLength(5);
  await cron(retryAt + 180001); expect(await captured()).toHaveLength(5);
  await cron(retryAt + 300000); expect(await captured()).toHaveLength(6);
  await cron(retryAt + 540000); expect(await captured()).toHaveLength(7);
  await cron(retryAt + 1020000); expect(await captured()).toHaveLength(8);
  await cron(retryAt + 1020001); expect(await captured()).toHaveLength(8);

  const removedDue = await account.create({ title: "Removed deadline", dueKind: "datetime", dueAt: new Date(retryAt + 2000000).toISOString(), timeZone: "UTC" });
  await cron(retryAt + 1100000);
  await context.request.patch(`/api/tasks/${removedDue.id}`, { headers, data: { dueKind: "none", dueAt: null, timeZone: null } });
  await cron(retryAt + 2100000); expect(await captured()).toHaveLength(8);
  // Enabling a device must not immediately announce already-overdue tasks.
  await account.create({ title: "Old task", dueKind: "datetime", dueAt: new Date(now - 60000).toISOString(), timeZone: "UTC" });
  await cron(retryAt + 2200000); expect(await captured()).toHaveLength(8);

  const day = Temporal.Now.plainDateISO("Asia/Tokyo").add({ days: 2 }).toString();
  const dateAt = Temporal.PlainDate.from(day).toPlainDateTime("09:00").toZonedDateTime("Asia/Tokyo").epochMilliseconds;
  await post("subscription", { ...device.subscription, timeZone: "Asia/Tokyo", dateTime: "09:00" });
  await account.create({ title: "Date only", dueKind: "date", dueAt: day, timeZone: null });
  await cron(dateAt - 1); expect(await captured()).toHaveLength(8);
  await cron(dateAt); expect(await captured()).toHaveLength(9);
  await post("subscription", { ...device.subscription, timeZone: "Asia/Tokyo", dateTime: "10:30" });
  await cron(dateAt + 5400000); expect(await captured()).toHaveLength(10);

  const secondDevice = pushDevice();
  expect((await post("subscription", { ...secondDevice.subscription, timeZone: "Asia/Tokyo", dateTime: "23:59" })).ok()).toBeTruthy();
  const bothAt = dateAt + 6000000;
  await account.create({ title: "Both devices", dueKind: "datetime", dueAt: new Date(bothAt).toISOString(), timeZone: "UTC" });
  await cron(bothAt);
  expect(await captured()).toHaveLength(11);
  expect(await captured(secondDevice.subscription.endpoint)).toHaveLength(1);
  expect(secondDevice.decrypt((await captured(secondDevice.subscription.endpoint))[0].body).body).toBe("Both devices");
  await context.request.delete("/api/push/subscription", { headers, data: { endpoint: secondDevice.subscription.endpoint } });

  const other = await browser.newContext({ baseURL: "http://localhost:8790", extraHTTPHeaders: { "CF-Connecting-IP": `2001:db8:${crypto.randomUUID().slice(0, 4)}::2` } });
  try {
    const email = `push-other-${crypto.randomUUID()}@example.test`;
    await other.request.post("/api/auth/email-otp/send-verification-otp", { headers, data: { email, type: "sign-in" } });
    const signedIn = await (await other.request.post("/api/auth/sign-in/email-otp", { headers, data: { email, otp: await emailCode(other, email) } })).json();
    const otherHeaders = { ...headers, "X-Dodo-Account": signedIn.user.id };
    expect(await (await other.request.post("/api/push/status", { headers: otherHeaders, data: { endpoint } })).json()).toMatchObject({ enabled: false });
    await other.request.delete("/api/push/subscription", { headers: otherHeaders, data: { endpoint } });
    expect(await (await post("status", { endpoint })).json()).toMatchObject({ enabled: true });
  } finally { await other.close(); }
  expect((await post("subscription", { ...device.subscription, endpoint: "http://127.0.0.1/private", timeZone: "UTC" })).status()).toBe(400);
  expect((await post("subscription", { ...device.subscription, keys: { auth: "bad", p256dh: "bad" }, timeZone: "UTC" })).status()).toBe(400);
  expect((await post("subscription", { ...device.subscription, timeZone: "UTC", dateTime: "25:00" })).status()).toBe(400);
  expect((await post("subscription", { endpoint, padding: "x".repeat(5000) })).status()).toBe(400);
  expect((await context.request.post("/api/push/subscription", { headers: { ...headers, Origin: "https://evil.example" }, data: device.subscription })).status()).toBe(403);
  expect((await context.request.get("/api/push/config", { headers: { ...headers, "X-Dodo-Account": "other" } })).status()).toBe(403);
  const anonymous = await playwright.request.newContext({ baseURL: "http://localhost:8790" });
  try { expect((await anonymous.get("/api/push/config")).status()).toBe(401); } finally { await anonymous.dispose(); }
  expect((await post("test", { endpoint })).ok()).toBeTruthy();
  expect((await post("test", { endpoint })).status()).toBe(429);
  const expireAt = dateAt + 7200000;
  await account.create({ title: "Expired device", dueKind: "datetime", dueAt: new Date(expireAt).toISOString(), timeZone: "UTC" });
  await context.request.put("/__dev/push", { data: { endpoint, responses: [{ status: 410 }] } });
  await cron(expireAt);
  expect(await (await post("status", { endpoint })).json()).toMatchObject({ enabled: false });
  expect(await captured(secondDevice.subscription.endpoint)).toHaveLength(1);
});

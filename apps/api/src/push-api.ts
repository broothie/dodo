import { parseSubscription, validEndpoint, type Subscription } from "./push-schedule";
import { sendPush, vapidKeys, type PushEnv } from "./web-push";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
async function readBody(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  let text = "", size = 0;
  const decoder = new TextDecoder();
  if (reader) while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4096) { await reader.cancel(); throw new Error("Subscription request is too large."); }
    text += decoder.decode(value, { stream: true });
  }
  const value = JSON.parse(text + decoder.decode());
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid subscription request.");
  return value;
}
export async function pushApi(request: Request, env: PushEnv, owner: string) {
  const path = new URL(request.url).pathname;
  if (path === "/api/push/config") {
    if (request.method !== "GET") return json({ error: "Method not allowed." }, 405);
    return json({ publicKey: vapidKeys(env)?.publicKey ?? null });
  }
  if (!["/api/push/subscription", "/api/push/status", "/api/push/test"].includes(path)) return json({ error: "Not found." }, 404);
  if (!(path === "/api/push/subscription" ? ["POST", "DELETE"] : ["POST"]).includes(request.method)) return json({ error: "Method not allowed." }, 405);
  let body, endpoint;
  try { body = await readBody(request); endpoint = validEndpoint(body.endpoint); }
  catch (error) { return json({ error: error instanceof Error ? error.message : "Invalid push subscription." }, 400); }
  const db = env.DB;
  if (request.method === "DELETE") {
    await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND owner = ?").bind(endpoint, owner).run();
    return json({ enabled: false });
  }
  if (path === "/api/push/status") {
    const sub = await db.prepare("SELECT date_time, time_zone FROM push_subscriptions WHERE endpoint = ? AND owner = ?").bind(endpoint, owner).first<{ date_time: string; time_zone: string }>();
    return json({ enabled: !!sub, dateTime: sub?.date_time ?? "09:00", timeZone: sub?.time_zone ?? null });
  }
  if (!vapidKeys(env)) return json({ error: "Web Push has not been configured on this server." }, 503);
  if (path === "/api/push/test") {
    // Atomic per-device throttle also prevents repeated requests from flooding
    // an endpoint while another test request is still in flight.
    const now = Date.now();
    const sub = await db.prepare("UPDATE push_subscriptions SET last_test_at = ? WHERE endpoint = ? AND owner = ? AND last_test_at < ? RETURNING *")
      .bind(now, endpoint, owner, now - 30000).first<Subscription>();
    if (!sub) return json({ error: "Enable notifications first, or wait 30 seconds before testing again." }, 429);
    try {
      const response = await sendPush(env, sub, { title: "Dodo", body: "Notifications are enabled on this device.", tag: "dodo-test", accountId: owner.slice(5), url: "/", expiresAt: now + 3600000 });
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) {
        await db.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run();
        return json({ error: "This subscription expired. Enable notifications again." }, 410);
      }
      return response.ok ? json({ sent: true }) : json({ error: "The push service could not accept the notification. Try again later." }, 502);
    } catch { return json({ error: "The push service could not be reached. Try again later." }, 502); }
  }
  let input;
  try {
    input = parseSubscription(body);
    await crypto.subtle.importKey("raw", Uint8Array.from(atob(input.p256dh.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)), { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch { return json({ error: "Invalid subscription keys, timezone, or reminder time." }, 400); }
  const count = await db.prepare("SELECT count(*) AS count FROM push_subscriptions WHERE owner = ? AND endpoint != ?").bind(owner, endpoint).first<{ count: number }>();
  if ((count?.count ?? 0) >= 10) return json({ error: "At most ten devices can receive reminders for an account." }, 409);
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM push_reminders WHERE subscription_id IN (SELECT id FROM push_subscriptions WHERE endpoint = ? AND owner != ?)").bind(endpoint, owner),
    db.prepare(`INSERT INTO push_subscriptions (id, owner, endpoint, p256dh, auth, time_zone, date_time, enabled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET owner = excluded.owner,
      p256dh = excluded.p256dh, auth = excluded.auth, time_zone = excluded.time_zone, date_time = excluded.date_time,
      enabled_at = CASE WHEN push_subscriptions.owner = excluded.owner THEN push_subscriptions.enabled_at ELSE excluded.enabled_at END`)
      .bind(crypto.randomUUID(), owner, input.endpoint, input.p256dh, input.auth, input.timeZone, input.dateTime, now),
    db.prepare(`INSERT OR REPLACE INTO push_schedule_changes SELECT id, lower(hex(randomblob(16))) FROM tasks WHERE owner = ? AND due_kind != 'none'`).bind(owner),
  ]);
  return json({ enabled: true, dateTime: input.dateTime, timeZone: input.timeZone });
}

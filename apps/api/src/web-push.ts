import { buildPushPayload, type VapidKeys } from "@block65/webcrypto-web-push";
import { validEndpoint, type Subscription } from "./push-schedule";

export type PushEnv = Env & { WEB_PUSH_VAPID_KEYS?: string; PUSH_DEV_URL?: string };
export function vapidKeys(env: PushEnv): VapidKeys | null {
  if (!env.WEB_PUSH_VAPID_KEYS) return null;
  try {
    const keys = JSON.parse(env.WEB_PUSH_VAPID_KEYS);
    if (typeof keys.publicKey !== "string" || typeof keys.privateKey !== "string") return null;
    return { ...keys, subject: "mailto:login@dodotasks.xyz" };
  } catch { return null; }
}

export type PushNotice = { title: string; body: string; tag: string; accountId: string; taskId?: string; url: string; expiresAt: number };
export async function sendPush(env: PushEnv, sub: Subscription, notice: PushNotice): Promise<Response> {
  const keys = vapidKeys(env);
  if (!keys) throw new Error("Web Push is not configured.");
  const endpoint = validEndpoint(sub.endpoint);
  const payload = await buildPushPayload({ data: notice, options: { ttl: 3600, urgency: "high" } }, {
    endpoint, expirationTime: null, keys: { p256dh: sub.p256dh, auth: sub.auth },
  }, keys);
  // Only explicit local development can capture encrypted payloads. Production
  // cannot turn this into a general HTTP proxy or plaintext notification log.
  if (env.PUSH_DEV_URL && ["localhost", "127.0.0.1"].includes(new URL(env.BETTER_AUTH_URL).hostname)) {
    const sink = new URL(env.PUSH_DEV_URL);
    if (sink.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(sink.hostname)) throw new Error("Invalid local push capture URL.");
    const body = payload.body;
    return fetch(sink, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000), headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint, body: btoa(String.fromCharCode(...body)), headers: payload.headers }) });
  }
  return fetch(endpoint, { ...payload, redirect: "manual", signal: AbortSignal.timeout(10000) });
}

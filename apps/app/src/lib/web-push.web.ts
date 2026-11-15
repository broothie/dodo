import { apiBase } from "./auth-client";

export type PushState = { supported: boolean; enabled: boolean; configured: boolean; permission: NotificationPermission | "unsupported"; dateTime: string; timeZone: string };
export async function pushRequest(userId: string, path: string, data?: unknown, method = data ? "POST" : "GET") {
  const response = await fetch(`${apiBase}/api/push/${path}`, { method, credentials: "include", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "X-Dodo-Account": userId }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not update notifications.");
  return result;
}
export const supportsPush = () => typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
async function currentSubscription() {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return await registration?.pushManager.getSubscription() ?? null;
}
export async function getPushState(userId: string): Promise<PushState> {
  const initial: PushState = { supported: supportsPush(), enabled: false, configured: false, permission: supportsPush() ? Notification.permission : "unsupported", dateTime: "09:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  if (!initial.supported) return initial;
  const config = await pushRequest(userId, "config");
  const subscription = await currentSubscription();
  const status = subscription ? await pushRequest(userId, "status", { endpoint: subscription.endpoint }) : {};
  return { ...initial, configured: !!config.publicKey, enabled: !!status.enabled && Notification.permission === "granted", dateTime: status.dateTime ?? initial.dateTime, timeZone: status.timeZone ?? initial.timeZone };
}
async function workerRegistration() {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const registration = await navigator.serviceWorker.register(__DEV__ || local ? "/push-sw.js" : "/sw.js", { scope: "/" });
  // Wait for this registration, not an unrelated worker's ready promise.
  if (!registration.active) await new Promise<void>((resolve, reject) => {
    const worker = registration.installing ?? registration.waiting;
    const timer = setTimeout(() => { worker?.removeEventListener("statechange", changed); reject(new Error("Notification service did not start. Please try again.")); }, 10000);
    function changed() {
      if (worker?.state === "activated") { clearTimeout(timer); worker.removeEventListener("statechange", changed); resolve(); }
      if (worker?.state === "redundant") { clearTimeout(timer); worker.removeEventListener("statechange", changed); reject(new Error("Notification service could not start.")); }
    }
    worker?.addEventListener("statechange", changed); changed();
  });
  return registration;
}
export async function enablePush(userId: string, dateTime: string) {
  if (!supportsPush()) throw new Error("This browser does not support Web Push. On iPhone or iPad, add Dodo to your Home Screen first.");
  // Called directly by the button gesture, before network work (required on iOS).
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notifications are blocked. Allow notifications for Dodo in your browser or device settings.");
  const config = await pushRequest(userId, "config");
  if (!config.publicKey) throw new Error("Web Push has not been configured on this server.");
  const registration = await workerRegistration();
  let subscription = await registration.pushManager.getSubscription();
  const key = Uint8Array.from(atob(config.publicKey.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
  if (subscription?.options.applicationServerKey && !sameKey(new Uint8Array(subscription.options.applicationServerKey), key)) {
    await subscription.unsubscribe(); subscription = null;
  }
  const created = !subscription;
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try { await pushRequest(userId, "subscription", { ...subscription.toJSON(), dateTime, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }); }
  catch (error) { if (created) await subscription.unsubscribe().catch(() => {}); throw error; }
}
function sameKey(a: Uint8Array, b: Uint8Array) { return a.length === b.length && a.every((byte, i) => byte === b[i]); }
export async function updatePushTime(userId: string, dateTime: string) {
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("Enable notifications on this device first.");
  await pushRequest(userId, "subscription", { ...subscription.toJSON(), dateTime, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}
export async function disablePush(userId: string) {
  if (!supportsPush()) return;
  const subscription = await currentSubscription();
  if (!subscription) return;
  await pushRequest(userId, "subscription", { endpoint: subscription.endpoint }, "DELETE");
  await subscription.unsubscribe();
}
export async function stopPushOnSignOut(userId: string) {
  if (!supportsPush()) return;
  try {
    const subscription = await currentSubscription();
    if (!subscription) return;
    // Best effort even offline. A transport failure must not prevent clearing
    // the session; the worker checks that session before showing task text.
    try { await pushRequest(userId, "subscription", { endpoint: subscription.endpoint }, "DELETE"); } catch {}
    await subscription.unsubscribe();
  } catch { /* Signing out still invalidates the session checked by the worker. */ }
}
export async function testPush(userId: string) {
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("Enable notifications first.");
  await pushRequest(userId, "test", { endpoint: subscription.endpoint });
}

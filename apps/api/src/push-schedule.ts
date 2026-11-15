import { Temporal } from "@js-temporal/polyfill";

export type ReminderTask = { id: string; owner: string; title: string; completed_at: string | null; deleted_at: string | null; due_kind: string; due_at: string | null };
export type Subscription = { id: string; owner: string; endpoint: string; p256dh: string; auth: string; time_zone: string; date_time: string; enabled_at: number };
export const reminderLifetime = 24 * 60 * 60 * 1000;

export function reminderSchedule(task: ReminderTask, subscription: Subscription) {
  if (task.owner !== subscription.owner || task.completed_at || task.deleted_at || !task.due_at || task.due_kind === "none") return null;
  const at = task.due_kind === "datetime" ? Temporal.Instant.from(task.due_at).epochMilliseconds
    : Temporal.PlainDate.from(task.due_at).toPlainDateTime(subscription.date_time)
      // In a DST gap, use the next valid time; in an overlap, use the first.
      .toZonedDateTime(subscription.time_zone, { disambiguation: "compatible" }).epochMilliseconds;
  return { at, key: JSON.stringify([task.due_kind, task.due_at, ...(task.due_kind === "date" ? [subscription.time_zone, subscription.date_time] : [])]) };
}

export function retryDelay(attempt: number, retryAfter: string | null, now: number) {
  const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : NaN;
  const date = retryAfter ? Date.parse(retryAfter) - now : NaN;
  return Math.min(60 * 60 * 1000, Math.max(60_000 * 2 ** Math.min(attempt - 1, 6), Number.isFinite(seconds) ? seconds : Number.isFinite(date) ? date : 0));
}

export function parseSubscription(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("Expected a subscription.");
  const body = value as Record<string, unknown>;
  const endpoint = validEndpoint(body.endpoint);
  const keys = body.keys as Record<string, unknown> | undefined;
  const decode = (value: unknown, length: number) => {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid push key.");
    let bytes: string;
    try { bytes = atob(value.replace(/-/g, "+").replace(/_/g, "/")); } catch { throw new Error("Invalid push key."); }
    if (bytes.length !== length || (length === 65 && bytes.charCodeAt(0) !== 4)) throw new Error("Invalid push key.");
    return value;
  };
  if (typeof body.timeZone !== "string" || body.timeZone.length > 100 || /^[+-]/.test(body.timeZone)) throw new Error("Choose a named timezone.");
  new Intl.DateTimeFormat("en", { timeZone: body.timeZone });
  const dateTime = body.dateTime ?? "09:00";
  if (typeof dateTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dateTime)) throw new Error("Use a reminder time in HH:MM format.");
  return { endpoint, p256dh: decode(keys?.p256dh, 65), auth: decode(keys?.auth, 16), timeZone: body.timeZone, dateTime };
}

export function validEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new Error("Invalid push endpoint.");
  const url = new URL(value);
  // Subscriptions are capabilities, not arbitrary fetch destinations. Never
  // follow redirects or accept user-controlled hosts, IPs, ports or credentials.
  const host = url.hostname;
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      !(host === "fcm.googleapis.com" || host === "android.googleapis.com" || host === "updates.push.services.mozilla.com" ||
        host.endsWith(".push.services.mozilla.com") || host === "web.push.apple.com" || host.endsWith(".push.apple.com") || host.endsWith(".notify.windows.com")))
    throw new Error("Unsupported push service.");
  return url.href;
}

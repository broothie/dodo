import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parseSubscription, reminderSchedule, retryDelay, validEndpoint, type ReminderTask, type Subscription } from "../apps/api/src/push-schedule.ts";

const task: ReminderTask = { id: "task", owner: "user:one", title: "Task", completed_at: null, deleted_at: null, due_kind: "date", due_at: "2026-11-13" };
const subscription: Subscription = { id: "sub", owner: "user:one", endpoint: "https://fcm.googleapis.com/send/test", p256dh: "", auth: "", enabled_at: 0, time_zone: "America/Los_Angeles", date_time: "09:00" };

test("reminders use absolute timed deadlines and configurable wall times for date-only deadlines", () => {
  assert.equal(reminderSchedule(task, subscription)?.at, Date.parse("2026-11-13T17:00:00Z"));
  assert.equal(reminderSchedule(task, { ...subscription, date_time: "14:30" })?.at, Date.parse("2026-11-13T22:30:00Z"));
  const timed = { ...task, due_kind: "datetime", due_at: "2026-11-13T23:00:00Z" };
  assert.equal(reminderSchedule(timed, subscription)?.at, reminderSchedule(timed, { ...subscription, time_zone: "Asia/Tokyo", date_time: "01:00" })?.at);
  for (const patch of [{ completed_at: "done" }, { deleted_at: "deleted" }, { due_kind: "none", due_at: null }, { owner: "user:other" }])
    assert.equal(reminderSchedule({ ...task, ...patch }, subscription), null);
});

test("date-only reminder timezone conversion handles DST gaps, overlaps, and midnight", () => {
  assert.equal(reminderSchedule({ ...task, due_at: "2026-03-08" }, { ...subscription, date_time: "02:30" })?.at, Date.parse("2026-03-08T10:30:00Z"));
  assert.equal(reminderSchedule({ ...task, due_at: "2026-11-01" }, { ...subscription, date_time: "01:30" })?.at, Date.parse("2026-11-01T08:30:00Z"));
  assert.equal(reminderSchedule(task, { ...subscription, time_zone: "Asia/Tokyo", date_time: "00:00" })?.at, Date.parse("2026-11-12T15:00:00Z"));
});

test("subscription validation blocks arbitrary fetch destinations and malformed keys or local times", () => {
  for (const endpoint of ["http://fcm.googleapis.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://fcm.googleapis.com.evil.test/x", "https://evilfcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://u:p@fcm.googleapis.com/x", "https://web.push.apple.com/x#secret"])
    assert.throws(() => validEndpoint(endpoint));
  for (const endpoint of [subscription.endpoint, "https://web.push.apple.com/test", "https://updates.push.services.mozilla.com/wpush/v2/test", "https://wns.notify.windows.com/test"])
    assert.equal(validEndpoint(endpoint), endpoint);
  const value = { endpoint: subscription.endpoint, keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url"), auth: Buffer.alloc(16).toString("base64url") }, timeZone: subscription.time_zone };
  assert.equal(parseSubscription(value).dateTime, "09:00");
  for (const patch of [{ keys: { auth: "bad" } }, { dateTime: "24:00" }, { dateTime: "9:00" }, { timeZone: "+01:00" }, { timeZone: "Nowhere" }]) assert.throws(() => parseSubscription({ ...value, ...patch }));
});

test("push retries back off, honor Retry-After, and cap retry delays", () => {
  assert.equal(retryDelay(1, null, 0), 60000);
  assert.equal(retryDelay(2, null, 0), 120000);
  assert.equal(retryDelay(1, "180", 0), 180000);
  assert.equal(retryDelay(1, "Thu, 01 Jan 1970 00:05:00 GMT", 0), 300000);
  assert.equal(retryDelay(100, "9999999", 0), 3600000);
  assert.equal(retryDelay(1, "invalid", 0), 60000);
});

test("all migrations preserve task metadata, queue relevant legacy changes, and cascade subscription removal", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    for (const file of readdirSync("apps/api/migrations").sort()) db.exec(readFileSync(`apps/api/migrations/${file}`, "utf8"));
    db.prepare("INSERT INTO tasks(id, owner, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run("task", "user:one", "Task", "now", "now");
    const generation = () => (db.prepare("SELECT generation FROM push_schedule_changes WHERE task_id = 'task'").get() as { generation: string }).generation;
    const first = generation();
    db.exec("UPDATE tasks SET title = 'Changed' WHERE id = 'task'");
    assert.equal(generation(), first);
    db.exec("UPDATE tasks SET due_kind = 'date', due_at = '2026-11-13' WHERE id = 'task'");
    assert.notEqual(generation(), first);
    const second = generation();
    db.exec("UPDATE tasks SET completed_at = 'done' WHERE id = 'task'");
    assert.notEqual(generation(), second);
    db.exec("INSERT INTO push_subscriptions(id,owner,endpoint,p256dh,auth,time_zone,enabled_at) VALUES('sub','user:one','endpoint','key','auth','UTC',0)");
    db.exec("INSERT INTO push_reminders(id,subscription_id,task_id,due_key,scheduled_at,next_attempt_at) VALUES('job','sub','task','date',1,1)");
    assert.throws(() => db.exec("INSERT INTO push_reminders(id,subscription_id,task_id,due_key,scheduled_at,next_attempt_at) VALUES('duplicate','sub','task','date',1,1)"));
    db.exec("DELETE FROM push_subscriptions WHERE id = 'sub'");
    assert.equal(db.prepare("SELECT count(*) AS n FROM push_reminders").get()?.n, 0);
  } finally { db.close(); }
});

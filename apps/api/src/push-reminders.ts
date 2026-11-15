import { reminderLifetime, reminderSchedule, retryDelay, type ReminderTask, type Subscription } from "./push-schedule";
import { sendPush, vapidKeys, type PushEnv } from "./web-push";

type Job = { id: string; subscription_id: string; task_id: string; due_key: string; scheduled_at: number; attempts: number };
export async function refreshReminders(db: D1Database, now: number) {
  // A generation guards against an edit arriving while the cron is rebuilding
  // this task's schedules. Unprocessed work remains durable for the next tick.
  const changes = await db.prepare("SELECT task_id, generation FROM push_schedule_changes LIMIT 50").all<{ task_id: string; generation: string }>();
  for (const change of changes.results) {
    const task = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(change.task_id).first<ReminderTask>();
    const subscriptions = task ? (await db.prepare("SELECT * FROM push_subscriptions WHERE owner = ?").bind(task.owner).all<Subscription>()).results : [];
    const statements = [];
    const retained: string[] = [];
    for (const sub of subscriptions) {
      const schedule = task && reminderSchedule(task, sub);
      if (!schedule || schedule.at < sub.enabled_at || schedule.at < now - reminderLifetime) continue;
      const id = JSON.stringify([sub.id, task!.id, schedule.key]);
      retained.push(id);
      statements.push(db.prepare(`INSERT INTO push_reminders (id, subscription_id, task_id, due_key, scheduled_at, next_attempt_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(subscription_id, task_id, due_key) DO NOTHING`)
        .bind(id, sub.id, task!.id, schedule.key, schedule.at, schedule.at));
    }
    statements.push(db.prepare(`DELETE FROM push_reminders WHERE task_id = ? AND delivered_at IS NULL${retained.length ? ` AND id NOT IN (${retained.map(() => "?").join(",")})` : ""}`)
      .bind(change.task_id, ...retained));
    statements.push(db.prepare("DELETE FROM push_schedule_changes WHERE task_id = ? AND generation = ?").bind(change.task_id, change.generation));
    await db.batch(statements);
  }
}

export async function runPushReminders(env: PushEnv, now = Date.now()) {
  if (!vapidKeys(env)) return { sent: 0, retried: 0, expired: 0, disabled: true };
  await env.DB.prepare("DELETE FROM push_reminders WHERE (delivered_at IS NULL AND scheduled_at < ?) OR delivered_at < ?")
    .bind(now - reminderLifetime, now - 7 * reminderLifetime).run();
  await refreshReminders(env.DB, now);
  // Atomic lease prevents overlapping cron invocations from sending the same
  // job. A crashed invocation becomes eligible again after two minutes.
  const jobs = await env.DB.prepare(`UPDATE push_reminders SET lease_until = ?, attempts = attempts + 1
    WHERE id IN (SELECT id FROM push_reminders WHERE delivered_at IS NULL AND next_attempt_at <= ? AND lease_until <= ? ORDER BY next_attempt_at LIMIT 40)
    RETURNING *`).bind(now + 120000, now, now).all<Job>();
  const stats = { sent: 0, retried: 0, expired: 0, disabled: false };
  // Small batches bound concurrent connections without serial network delays.
  for (let i = 0; i < jobs.results.length; i += 5) await Promise.all(jobs.results.slice(i, i + 5).map(async job => {
    const [task, sub] = await Promise.all([
      env.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(job.task_id).first<ReminderTask>(),
      env.DB.prepare("SELECT * FROM push_subscriptions WHERE id = ?").bind(job.subscription_id).first<Subscription>(),
    ]);
    const schedule = task && sub && reminderSchedule(task, sub);
    // Recheck authoritative state at send time, even if scheduling is backlogged.
    if (!task || !sub || !schedule || schedule.key !== job.due_key || schedule.at < sub.enabled_at || schedule.at > now || schedule.at < now - reminderLifetime) {
      await env.DB.prepare("DELETE FROM push_reminders WHERE id = ?").bind(job.id).run(); return;
    }
    let response: Response | undefined;
    try {
      response = await sendPush(env, sub, { title: "Task due", body: task.title, tag: `dodo-task-${task.id}`,
        accountId: task.owner.slice(5), taskId: task.id, url: "/", expiresAt: Math.min(now + 3600000, schedule.at + reminderLifetime) });
      if (response.ok) {
        await env.DB.prepare("UPDATE push_reminders SET delivered_at = ?, lease_until = 0 WHERE id = ?").bind(now, job.id).run();
        stats.sent++; return;
      }
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run(); stats.expired++; return;
      }
      // Bad credentials and transient provider failures retry; retain no bodies
      // or endpoints in logs. A day-long expiry bounds outage catch-up.
    } catch { /* Timeout or network failure: retain the job for a later tick. */ }
    finally { await response?.body?.cancel().catch(() => {}); }
    await env.DB.prepare("UPDATE push_reminders SET next_attempt_at = ?, lease_until = 0 WHERE id = ? AND delivered_at IS NULL")
      .bind(now + retryDelay(job.attempts, response?.headers.get("Retry-After") ?? null, now), job.id).run();
    stats.retried++;
  }));
  console.log(JSON.stringify({ event: "push_reminders", ...stats }));
  return stats;
}

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  date_time TEXT NOT NULL DEFAULT '09:00',
  enabled_at INTEGER NOT NULL,
  last_test_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_owner ON push_subscriptions(owner);

-- Triggers cover both REST and RxDB writes, including legacy clients.
CREATE TABLE push_schedule_changes (task_id TEXT PRIMARY KEY, generation TEXT NOT NULL);
INSERT INTO push_schedule_changes SELECT id, lower(hex(randomblob(16))) FROM tasks WHERE due_kind != 'none';
CREATE TRIGGER push_task_insert AFTER INSERT ON tasks BEGIN
  INSERT OR REPLACE INTO push_schedule_changes VALUES (NEW.id, lower(hex(randomblob(16))));
END;
CREATE TRIGGER push_task_update AFTER UPDATE OF completed_at, deleted_at, due_kind, due_at, time_zone, owner ON tasks
WHEN NEW.completed_at IS NOT OLD.completed_at OR NEW.deleted_at IS NOT OLD.deleted_at
  OR NEW.due_kind IS NOT OLD.due_kind OR NEW.due_at IS NOT OLD.due_at
  OR NEW.time_zone IS NOT OLD.time_zone OR NEW.owner IS NOT OLD.owner
BEGIN
  INSERT OR REPLACE INTO push_schedule_changes VALUES (NEW.id, lower(hex(randomblob(16))));
END;

CREATE TABLE push_reminders (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  due_key TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER,
  UNIQUE(subscription_id, task_id, due_key)
);
CREATE INDEX push_reminders_ready ON push_reminders(next_attempt_at, lease_until) WHERE delivered_at IS NULL;
CREATE INDEX push_reminders_task ON push_reminders(task_id);

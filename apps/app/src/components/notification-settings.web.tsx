import { useEffect, useState } from "react";
import Bell from "lucide-react-native/icons/bell";
import Clock from "lucide-react-native/icons/clock";
import { Button, Card, Dialog, H3, Paragraph, ScrollView, XStack, YStack } from "tamagui";
import { disablePush, enablePush, getPushState, testPush, updatePushTime, type PushState } from "../lib/web-push.web";
import { TimeField } from "./date-fields";

function ReminderTimeDialog({ initial, busy, onSave, onClose }: { initial: string; busy: boolean; onSave: (time: string) => Promise<void>; onClose: () => void }) {
  const [time, setTime] = useState(initial);
  const [error, setError] = useState("");
  async function save() {
    try { setError(""); await onSave(time); onClose(); }
    catch (error) { setError(error instanceof Error ? error.message : "Could not save reminder time."); }
  }
  return <Dialog modal open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay opacity={0.6} onPress={() => { if (!busy) onClose(); }} />
      <Dialog.Content w="90%" maxW={400} maxH="90%" gap="3">
        <Dialog.Title>Date-only reminders</Dialog.Title>
        <Dialog.Description>Choose when to be notified for tasks with no time.</Dialog.Description>
        <ScrollView keyboardShouldPersistTaps="handled">
          <YStack gap="3">
            <XStack>
              <TimeField value={time} onChangeText={setTime} disabled={busy} aria-label="Date-only reminder time" />
            </XStack>
            {!!error && <Paragraph theme="red" role="alert">{error}</Paragraph>}
            <XStack justify="flex-end" gap="2">
              <Button disabled={busy} onPress={onClose}>Cancel</Button>
              <Button theme="green" disabled={busy} onPress={() => void save()}>Save</Button>
            </XStack>
          </YStack>
        </ScrollView>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog>;
}

export function NotificationSettings({ userId }: { userId: string }) {
  const [state, setState] = useState<PushState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [editingTime, setEditingTime] = useState(false);
  useEffect(() => {
    let active = true;
    const refresh = () => { if (document.visibilityState === "visible") getPushState(userId).then(value => { if (active) setState(value); }).catch(error => { if (active) setError(error.message); }); };
    refresh(); document.addEventListener("visibilitychange", refresh);
    return () => { active = false; document.removeEventListener("visibilitychange", refresh); };
  }, [userId]);
  async function act(action: () => Promise<void>, success = "") {
    if (busy) return;
    setBusy(true); setError(""); setMessage("");
    try { await action(); setState(await getPushState(userId)); setMessage(success); }
    catch (error) { setError(error instanceof Error ? error.message : "Could not update notifications."); }
    finally { setBusy(false); }
  }
  const timeLabel = state ? new Date(`2000-01-15T${state.dateTime}:00`).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
  return <Card theme="level2" p="4" gap="3">
    <H3>Notifications</H3>
    {!state ? <Paragraph>Checking notification settings…</Paragraph> : !state.supported ? (
      <Paragraph>Web Push is unavailable in this browser. On iPhone or iPad, add Dodo to your Home Screen and open it there.</Paragraph>
    ) : !state.configured ? <Paragraph>Notifications have not been configured on this server.</Paragraph> : (
      <>
        <Paragraph>{state.enabled ? "Due reminders are enabled on this device." : "Get notified when tasks are due, even when Dodo is closed."}</Paragraph>
        {state.permission === "denied" && <Paragraph>Notifications are blocked. Allow Dodo in your browser or device notification settings.</Paragraph>}
        {state.enabled && <YStack gap="2">
          <Paragraph size="sm">Date-only reminders</Paragraph>
          <Button self="flex-start" rounded="full" size="sm" icon={Clock} disabled={busy} onPress={() => setEditingTime(true)} aria-label="Change date-only reminder time">{timeLabel}</Button>
          <Paragraph size="xs">{state.timeZone}. Tasks with a time notify when due.</Paragraph>
        </YStack>}
        <XStack gap="2" flexWrap="wrap">
          <Button size="sm" icon={Bell} disabled={busy || state.permission === "denied"} onPress={() => void act(() => state.enabled ? disablePush(userId) : enablePush(userId, state.dateTime))}>
            {state.enabled ? "Disable notifications" : "Enable notifications"}
          </Button>
          {state.enabled && <Button size="sm" disabled={busy} onPress={() => void act(() => testPush(userId), "Test notification sent.")}>Test notification</Button>}
        </XStack>
      </>
    )}
    {!!error && <Paragraph theme="red" role="alert">{error}</Paragraph>}
    {!!message && <Paragraph role="status">{message}</Paragraph>}
    {editingTime && state && <ReminderTimeDialog initial={state.dateTime} busy={busy} onClose={() => setEditingTime(false)} onSave={async time => {
      setBusy(true);
      try { await updatePushTime(userId, time); setState(await getPushState(userId)); }
      finally { setBusy(false); }
    }} />}
  </Card>;
}

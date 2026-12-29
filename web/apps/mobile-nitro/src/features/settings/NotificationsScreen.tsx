import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@falq/client-runtime/errors";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { getFalqPushEndpoint, setFalqPushEndpoint, syncPushRegistration } from "../../falq/deviceSync.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import {
  type NotificationPermission,
  pushRegistrationAtom,
  readNotificationPermission,
  refreshPushRegistration,
  requestNotificationPermission,
  updateLiveActivityRegistrationPreference,
} from "../notifications/pushRegistration.ts";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";

async function alertOpenSettings(title: string, message: string): Promise<void> {
  const buttons = [
    { title: mNow(msg("Cancel")), style: "cancel" as const },
    { title: mNow(msg("Open Settings")) },
  ];
  if ((await showAlert(title, message, buttons)) === 1) t3Platform().openAppSettings();
}

function isAndroidLiveUpdateSettingsSupported(): boolean {
  if (Platform.OS !== "android") return false;
  try {
    const version = t3Platform().getAppBuild().systemVersion;
    const major = Number.parseInt(version.split(".")[0] ?? "", 10);
    return Number.isFinite(major) && major >= 36;
  } catch {
    return false;
  }
}

/** Settings → Notifications: UnifiedPush / device notifications and ongoing agent activity. */
export function NotificationsScreen() {
  const m = useMessages();
  const registration = useAtomValue(pushRegistrationAtom);
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [permission, setPermission] = useState<NotificationPermission | "checking">("checking");
  const [requesting, setRequesting] = useState(false);
  const [liveActivityUpdating, setLiveActivityUpdating] = useState(false);
  const [savingOnlyWhenNeeded, setSavingOnlyWhenNeeded] = useState(false);
  const liveActivityWriteInFlight = useRef(false);

  const isAndroid = Platform.OS === "android";
  const supportsAndroidLiveUpdateSettings = isAndroidLiveUpdateSettingsSupported();
  const environmentCount = catalog.entries.size;

  useEffect(() => {
    let current = true;
    const read = () =>
      void readNotificationPermission().then((next) => {
        if (current) setPermission(next);
      });
    read();
    const stop = onAppStateChange((state) => {
      if (state === "active") read();
    });
    return () => {
      current = false;
      stop();
    };
  }, []);

  const enableNotifications = async () => {
    if (permission === "denied") {
      await alertOpenSettings(
        mNow(msg("Notifications disabled")),
        mNow(msg("Notifications were denied for this app. Open Settings to enable them.")),
      );
      return;
    }
    setRequesting(true);
    const next = await requestNotificationPermission().catch(() => null);
    setRequesting(false);
    if (next === null) {
      void showAlert(
        mNow(msg("Notifications unavailable")),
        mNow(msg("Could not request notification permission.")),
      );
      return;
    }
    setPermission(next);
    if (next === "denied") {
      void showAlert(
        mNow(msg("Notifications disabled")),
        mNow(msg("Notifications were not enabled.")),
      );
      return;
    }
    const existingEndpoint = getFalqPushEndpoint();
    if (existingEndpoint) {
      setFalqPushEndpoint(existingEndpoint);
      await syncPushRegistration(existingEndpoint);
    } else {
      await refreshPushRegistration();
    }
  };

  const onNotificationsChange = (value: boolean) => {
    if (value) {
      void enableNotifications();
      return;
    }
    void alertOpenSettings(
      mNow(msg("Disable notifications")),
      mNow(msg`Open system Settings to disable notifications for ${{ product: "Falq" }}.`),
    );
  };

  const onOnlyWhenNeededChange = async (notificationsOnlyWhenNeeded: boolean) => {
    setSavingOnlyWhenNeeded(true);
    try {
      await savePreferences({ notificationsOnlyWhenNeeded }).catch(() => undefined);
      await refreshPushRegistration();
    } finally {
      setSavingOnlyWhenNeeded(false);
    }
  };

  const onLiveActivitiesChange = async (enabled: boolean) => {
    if (liveActivityWriteInFlight.current) return;

    liveActivityWriteInFlight.current = true;
    setLiveActivityUpdating(true);
    try {
      if (enabled && isAndroid) {
        const nextPerm = await requestNotificationPermission().catch(() => null);
        if (nextPerm === null) {
          void showAlert(
            mNow(msg("Ongoing activity unavailable")),
            mNow(msg("Could not enable agent notifications.")),
          );
          return;
        }
        setPermission(nextPerm);
        if (nextPerm !== "granted") {
          await alertOpenSettings(
            mNow(msg("Notification permission needed")),
            mNow(msg("Enable notifications in system Settings to show ongoing agent activity.")),
          );
          return;
        }
      }

      await savePreferences({ liveActivitiesEnabled: enabled });
      await updateLiveActivityRegistrationPreference(enabled);
    } catch (error) {
      void showAlert(
        isAndroid
          ? mNow(msg("Ongoing activity unavailable"))
          : mNow(msg("Live Activities unavailable")),
        error instanceof Error
          ? (errorDisplayMessage(error, mNow) ?? error.message)
          : mNow(msg("Could not enable agent activity updates.")),
      );
    } finally {
      liveActivityWriteInFlight.current = false;
      setLiveActivityUpdating(false);
    }
  };

  const notificationsReady =
    permission === "granted" &&
    (registration.status === "registered" || getFalqPushEndpoint() !== null || environmentCount > 0);
  const liveActivityTitle = isAndroid
    ? supportsAndroidLiveUpdateSettings
      ? m(msg("Agent Live Updates"))
      : m(msg("Ongoing Agent Activity"))
    : m(msg("Live Activity Updates"));
  const liveActivityDescription = isAndroid
    ? m(msg("Show running agents and pending approvals in an ongoing notification"))
    : m(msg("Show running agents and pending approvals on the Lock Screen and Dynamic Island"));
  const liveActivityChecked = !preferencesLoaded
    ? null
    : preferences.liveActivitiesEnabled || liveActivityUpdating;

  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Agent activity"))}>
        <ToggleRow
          title={m(msg("Device Notifications"))}
          description={m(
            msg("Approvals, questions and finished work, delivered directly by your Falq server"),
          )}
          value={permission === "checking" ? null : notificationsReady}
          disabled={requesting}
          onChange={onNotificationsChange}
        />
        <ToggleRow
          title={m(msg("Only when a thread needs you"))}
          description={m(msg("Approvals, questions and failures. Finished turns stay quiet."))}
          value={preferencesLoaded ? preferences.notificationsOnlyWhenNeeded : null}
          disabled={savingOnlyWhenNeeded}
          onChange={(value) => void onOnlyWhenNeededChange(value)}
        />
        <ToggleRow
          title={liveActivityTitle}
          description={liveActivityDescription}
          value={liveActivityChecked}
          disabled={!preferencesLoaded || liveActivityUpdating}
          onChange={(value) => void onLiveActivitiesChange(value)}
        />
        {supportsAndroidLiveUpdateSettings ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Live Update Settings"))}
            onPress={() => {
              if (!t3Platform().openAndroidLiveUpdateSettings()) {
                void showAlert(
                  mNow(msg("Couldn't open Settings")),
                  mNow(
                    msg`Open Android Settings, select ${{ product: "Falq" }}, then enable Live Updates in Notifications.`,
                  ),
                );
              }
            }}
          />
        ) : null}
      </GroupedSection>
      {environmentCount === 0 ? (
        <Note>
          {m(msg("Pair a Falq server in Environments to receive UnifiedPush notifications."))}
        </Note>
      ) : null}
    </SettingsPage>
  );
}

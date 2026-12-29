import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@falq/client-runtime/errors";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, TextInput, View } from "nitro-ui-renderer";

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
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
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
  const theme = useTheme();
  const registration = useAtomValue(pushRegistrationAtom);
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [permission, setPermission] = useState<NotificationPermission | "checking">("checking");
  const [requesting, setRequesting] = useState(false);
  const [liveActivityUpdating, setLiveActivityUpdating] = useState(false);
  const [savingOnlyWhenNeeded, setSavingOnlyWhenNeeded] = useState(false);
  const [savedEndpoint, setSavedEndpoint] = useState<string | null>(() => getFalqPushEndpoint());
  const [endpointDraft, setEndpointDraft] = useState<string>(() => getFalqPushEndpoint() ?? "");
  const [syncingEndpoint, setSyncingEndpoint] = useState(false);
  const [endpointStatus, setEndpointStatus] = useState<string | null>(null);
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

  const saveUnifiedPushEndpoint = async () => {
    const trimmed = endpointDraft.trim();
    setSyncingEndpoint(true);
    setEndpointStatus(null);
    try {
      setFalqPushEndpoint(trimmed.length > 0 ? trimmed : null);
      setSavedEndpoint(trimmed.length > 0 ? trimmed : null);
      if (trimmed.length > 0) {
        const synced = await syncPushRegistration(trimmed);
        setEndpointStatus(
          synced
            ? mNow(msg("Registered with Falq server"))
            : mNow(msg("Endpoint saved; will register when connected")),
        );
      } else {
        setEndpointStatus(mNow(msg("UnifiedPush endpoint cleared")));
      }
    } finally {
      setSyncingEndpoint(false);
    }
  };

  const notificationsReady =
    permission === "granted" &&
    ((registration.status === "registered" && registration.withPushToken) ||
      savedEndpoint !== null);
  const registrationStatusLabel =
    savedEndpoint !== null
      ? endpointStatus ?? m(msg("UnifiedPush endpoint configured"))
      : registration.status === "registered" && registration.withPushToken
        ? m(msg("Registered"))
        : registration.status === "pending"
          ? m(msg("Registering…"))
          : registration.status === "failed"
            ? m(msg("Registration failed"))
            : m(msg("Not registered"));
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
      <GroupedSection
        title={m(msg("UnifiedPush"))}
        footer={registrationStatusLabel}
      >
        <View layout={{ flexDirection: "column", gap: 10, padding: 14 }}>
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(
              msg(
                "Paste your UnifiedPush distributor endpoint (e.g. ntfy) to receive alerts directly from your Falq server without Google/Clerk cloud relay.",
              ),
            )}
          </Text>
          <TextInput
            defaultValue={endpointDraft}
            placeholder="https://ntfy.sh/up..."
            onTextChanged={(e) => setEndpointDraft(e.text)}
            layout={{ height: 40, paddingHorizontal: 10, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 10,
            }}
          />
          <View layout={{ flexDirection: "row", gap: 8 }}>
            <Pressable
              disabled={syncingEndpoint}
              onPress={() => void saveUnifiedPushEndpoint()}
              layout={{
                flex: 1,
                paddingVertical: 9,
                alignItems: "center",
                justifyContent: "center",
              }}
              style={{
                background: theme.primary,
                cornerRadius: 10,
                opacity: syncingEndpoint ? 0.5 : 1,
              }}
            >
              <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>
                {syncingEndpoint ? m(msg("Registering…")) : m(msg("Save & Register"))}
              </Text>
            </Pressable>
            {savedEndpoint !== null ? (
              <Pressable
                disabled={syncingEndpoint}
                onPress={() => {
                  setEndpointDraft("");
                  setFalqPushEndpoint(null);
                  setSavedEndpoint(null);
                  setEndpointStatus(mNow(msg("UnifiedPush endpoint cleared")));
                }}
                layout={{
                  paddingHorizontal: 14,
                  paddingVertical: 9,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                }}
                style={{
                  background: theme.card,
                  borderColor: theme.border,
                  cornerRadius: 10,
                }}
              >
                <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
                  {m(msg("Clear"))}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </GroupedSection>
      {environmentCount === 0 ? (
        <Note>
          {m(msg("Pair a Falq server in Environments to receive UnifiedPush notifications."))}
        </Note>
      ) : null}
    </SettingsPage>
  );
}

import { prisma } from "../lib/prisma";

export interface NotificationPreferences {
  emailEnabled: boolean;
  smsEnabled: boolean;
  webhookEnabled: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  emailEnabled: true,
  smsEnabled: true,
  webhookEnabled: true,
};

const preferenceModel = () => (prisma as any).notificationPreference;

/**
 * The single place saved preferences are turned into a `NotificationPreferences`: any channel
 * the row doesn't carry (no row yet, or a column added later) takes `DEFAULT_NOTIFICATION_PREFERENCES`,
 * so a new user is treated the same whether they were read, failed open, or just saved.
 */
function withDefaults(
  row: Partial<NotificationPreferences> | null | undefined
): NotificationPreferences {
  return {
    emailEnabled: row?.emailEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.emailEnabled,
    smsEnabled: row?.smsEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.smsEnabled,
    webhookEnabled: row?.webhookEnabled ?? DEFAULT_NOTIFICATION_PREFERENCES.webhookEnabled,
  };
}

/** Reads preferences, failing open so legacy users and temporary DB outages retain delivery. */
export async function getNotificationPreferences(
  userId: string
): Promise<NotificationPreferences> {
  try {
    const row = await preferenceModel().findUnique({ where: { userId } });
    return withDefaults(row);
  } catch (error) {
    console.warn(JSON.stringify({
      level: "warn",
      message: "notification_preferences_read_failed_open",
      userId,
      error: error instanceof Error ? error.message : String(error),
    }));
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

export async function upsertNotificationPreferences(
  userId: string,
  preferences: NotificationPreferences
): Promise<NotificationPreferences> {
  const row = await preferenceModel().upsert({
    where: { userId },
    create: { userId, ...DEFAULT_NOTIFICATION_PREFERENCES, ...preferences },
    update: preferences,
  });
  return withDefaults(row);
}

export function isNotificationChannelEnabled(
  preferences: NotificationPreferences,
  channel: "EMAIL" | "SMS" | "WEBHOOK"
): boolean {
  if (channel === "EMAIL") return preferences.emailEnabled;
  if (channel === "SMS") return preferences.smsEnabled;
  return preferences.webhookEnabled;
}

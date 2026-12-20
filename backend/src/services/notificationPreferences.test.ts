/**
 * Tests for notificationPreferences: defaults must be identical for a new user whether their
 * preferences are read, fail open, saved, or ensured.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const model = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("../lib/prisma", () => ({ prisma: { notificationPreference: model } }));

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  getNotificationPreferences,
  isNotificationChannelEnabled,
  upsertNotificationPreferences,
} from "./notificationPreferences";

describe("notification preference defaults", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("enables every channel by default", () => {
    expect(DEFAULT_NOTIFICATION_PREFERENCES).toEqual({
      emailEnabled: true,
      smsEnabled: true,
      webhookEnabled: true,
    });
  });

  it("returns the defaults for a user with no saved row", async () => {
    model.findUnique.mockResolvedValueOnce(null);

    expect(await getNotificationPreferences("new-user")).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it("returns the same defaults when the read fails open", async () => {
    model.findUnique.mockRejectedValueOnce(new Error("db down"));

    expect(await getNotificationPreferences("new-user")).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it("returns a fresh copy of the defaults so callers cannot mutate them", async () => {
    model.findUnique.mockRejectedValueOnce(new Error("db down"));

    const prefs = await getNotificationPreferences("new-user");
    prefs.emailEnabled = false;

    expect(DEFAULT_NOTIFICATION_PREFERENCES.emailEnabled).toBe(true);
  });

  it("fills channels missing from a saved row with the defaults and keeps saved values", async () => {
    model.findUnique.mockResolvedValueOnce({ emailEnabled: false, smsEnabled: null });

    expect(await getNotificationPreferences("u1")).toEqual({
      emailEnabled: false,
      smsEnabled: true,
      webhookEnabled: true,
    });
  });

  it("treats every channel as enabled for the default preferences", () => {
    for (const channel of ["EMAIL", "SMS", "WEBHOOK"] as const) {
      expect(isNotificationChannelEnabled(DEFAULT_NOTIFICATION_PREFERENCES, channel)).toBe(true);
    }
  });

  it("creates a user's first row from the defaults overlaid with what was saved", async () => {
    model.upsert.mockImplementationOnce(async ({ create }) => create);

    const saved = await upsertNotificationPreferences("u1", {
      emailEnabled: false,
      smsEnabled: true,
      webhookEnabled: true,
    });

    expect(model.upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      create: { userId: "u1", emailEnabled: false, smsEnabled: true, webhookEnabled: true },
      update: { emailEnabled: false, smsEnabled: true, webhookEnabled: true },
    });
    expect(saved).toEqual({ emailEnabled: false, smsEnabled: true, webhookEnabled: true });
  });
});

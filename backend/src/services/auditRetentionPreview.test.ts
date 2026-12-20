/**
 * Tests for previewAuditRetention (dry-run mode of the audit retention job).
 *
 * Verifies the preview reports the same archive/purge counts the job would act
 * on and performs no writes: no archive files, checkpoints, purges or metrics.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const mockGetAuditLogs = vi.fn();
const mockPurgeAuditLogs = vi.fn();

vi.mock("../config/database", () => ({
  Database: {
    getAuditLogs: (...args: any[]) => mockGetAuditLogs(...args),
    purgeAuditLogs: (...args: any[]) => mockPurgeAuditLogs(...args),
  },
}));

const mockArchiveAuditRecords = vi.fn();
vi.mock("./backup", () => ({
  backupService: {
    archiveAuditRecords: (...args: any[]) => mockArchiveAuditRecords(...args),
  },
}));

const mockCheckpointSave = vi.fn();
vi.mock("./auditArchiveCheckpoint", () => ({
  AuditArchiveCheckpointStore: vi.fn().mockImplementation(() => ({
    load: vi.fn(),
    save: mockCheckpointSave,
    clear: vi.fn(),
    getCached: vi.fn().mockReturnValue(null),
  })),
}));

const mockRecordBackgroundJob = vi.fn();
vi.mock("../lib/metrics", () => ({
  MetricsCollector: { recordBackgroundJob: (...args: any[]) => mockRecordBackgroundJob(...args) },
}));

import { previewAuditRetention } from "./auditRetentionJob";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const log = (daysAgo: number) => ({
  id: `log-${daysAgo}`,
  timestamp: new Date(NOW - daysAgo * DAY),
});

describe("previewAuditRetention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("counts records the job would archive and purge for the retention window", async () => {
    mockGetAuditLogs.mockResolvedValue([log(1), log(30), log(100), log(200), log(400)]);

    const preview = await previewAuditRetention(90, NOW);

    expect(preview).toMatchObject({
      dryRun: true,
      retentionDays: 90,
      totalRecords: 5,
      wouldArchive: { warm: 3, cold: 1 },
      wouldPurge: 3,
      safeToPurge: true,
    });
    expect(preview.generatedAt).toBe(new Date(NOW).toISOString());
    expect(preview.cutoffs).toEqual({
      purge: new Date(NOW - 90 * DAY).toISOString(),
      warmArchive: new Date(NOW - 90 * DAY).toISOString(),
      coldArchive: new Date(NOW - 365 * DAY).toISOString(),
    });
  });

  it("uses the 91-day warm cutoff when the retention window is longer", async () => {
    mockGetAuditLogs.mockResolvedValue([log(100), log(200), log(400)]);

    const preview = await previewAuditRetention(180, NOW);

    expect(preview.wouldArchive).toEqual({ warm: 3, cold: 1 });
    expect(preview.wouldPurge).toBe(2);
    expect(preview.cutoffs.warmArchive).toBe(new Date(NOW - 91 * DAY).toISOString());
    expect(preview.safeToPurge).toBe(true);
  });

  it("does not count a record exactly at the cutoff", async () => {
    mockGetAuditLogs.mockResolvedValue([log(90)]);

    const preview = await previewAuditRetention(90, NOW);

    expect(preview.wouldPurge).toBe(0);
    expect(preview.wouldArchive.warm).toBe(0);
  });

  it("reports zeros for an empty audit table", async () => {
    mockGetAuditLogs.mockResolvedValue([]);

    const preview = await previewAuditRetention(90, NOW);

    expect(preview).toMatchObject({
      totalRecords: 0,
      wouldArchive: { warm: 0, cold: 0 },
      wouldPurge: 0,
    });
  });

  it("performs no archive, checkpoint, purge or metrics writes", async () => {
    mockGetAuditLogs.mockResolvedValue([log(400), log(200), log(1)]);

    await previewAuditRetention(30, NOW);

    expect(mockArchiveAuditRecords).not.toHaveBeenCalled();
    expect(mockCheckpointSave).not.toHaveBeenCalled();
    expect(mockPurgeAuditLogs).not.toHaveBeenCalled();
    expect(mockRecordBackgroundJob).not.toHaveBeenCalled();
  });

  it("propagates database failures to the caller", async () => {
    mockGetAuditLogs.mockRejectedValue(new Error("db down"));

    await expect(previewAuditRetention(90, NOW)).rejects.toThrow("db down");
  });
});

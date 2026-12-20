import { describe, it, expect, beforeEach, vi } from "vitest";
import request from "supertest";
import express from "express";
import tokenRoutes from "./tokens";
import { prisma } from "../lib/prisma";

// Mock Prisma
vi.mock("../lib/prisma", () => ({
  prisma: {
    token: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

const TENANT_ID = "GCREATOR1";

const app = express();
app.use(express.json());
app.use("/api/tokens", tokenRoutes);

/** Helper: attach the required tenant header to every request */
function withTenant(r: request.Test): request.Test {
  return r.set("X-Tenant-ID", TENANT_ID);
}

describe("GET /api/tokens/search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const mockTokens = [
    {
      id: "1",
      address: "GABC123",
      creator: TENANT_ID,
      name: "Test Token",
      symbol: "TEST",
      decimals: 18,
      totalSupply: BigInt(1000000),
      initialSupply: BigInt(1000000),
      totalBurned: BigInt(100000),
      burnCount: 5,
      metadataUri: "ipfs://test",
      createdAt: new Date("2024-01-01"),
      updatedAt: new Date("2024-01-01"),
    },
    {
      id: "2",
      address: "GDEF456",
      creator: TENANT_ID,
      name: "Another Token",
      symbol: "ANOT",
      decimals: 18,
      totalSupply: BigInt(500000),
      initialSupply: BigInt(500000),
      totalBurned: BigInt(0),
      burnCount: 0,
      metadataUri: null,
      createdAt: new Date("2024-01-02"),
      updatedAt: new Date("2024-01-02"),
    },
  ];

  it("should return 400 when tenant header is missing", async () => {
    const response = await request(app).get("/api/tokens/search");
    expect(response.status).toBe(400);
  });

  it("should return all tokens with default pagination", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const response = await withTenant(request(app).get("/api/tokens/search"));

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toHaveLength(2);
    expect(response.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 2,
      totalPages: 1,
      hasNext: false,
      hasPrev: false,
      nextCursor: null,
      hasMore: false,
    });
  });

  it("preserves large token supplies as exact decimal strings in JSON", async () => {
    const largeSupply = BigInt("900719925474099312345678901234567890");
    vi.mocked(prisma.token.findMany).mockResolvedValue([{
      ...mockTokens[0],
      totalSupply: largeSupply,
      initialSupply: largeSupply,
      totalBurned: BigInt("123456789012345678901234567890"),
    }] as any);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(request(app).get("/api/tokens/search"));

    expect(response.status).toBe(200);
    expect(response.body.data[0].totalSupply).toBe("900719925474099312345678901234567890");
    expect(response.body.data[0].initialSupply).toBe("900719925474099312345678901234567890");
    expect(response.body.data[0].totalBurned).toBe("123456789012345678901234567890");
  });

  it("should always scope queries to the tenant (creator)", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    await withTenant(request(app).get("/api/tokens/search"));

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: expect.arrayContaining([{ creator: TENANT_ID }]) },
      })
    );
  });

  it("should search by name (case insensitive)", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[0]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(
      request(app).get("/api/tokens/search?q=test")
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].name).toBe("Test Token");
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            {
              OR: [
                { name: { contains: "test", mode: "insensitive" } },
                { symbol: { contains: "test", mode: "insensitive" } },
              ],
            },
          ]),
        },
      })
    );
  });

  it("should filter by date range", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[0]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(
      request(app).get(
        "/api/tokens/search?startDate=2024-01-01T00:00:00.000Z&endDate=2024-01-31T23:59:59.999Z"
      )
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            {
              createdAt: {
                gte: new Date("2024-01-01T00:00:00.000Z"),
                lte: new Date("2024-01-31T23:59:59.999Z"),
              },
            },
          ]),
        },
      })
    );
  });

  it("should filter by supply range", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[1]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(
      request(app).get("/api/tokens/search?minSupply=100000&maxSupply=600000")
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            {
              totalSupply: {
                gte: BigInt(100000),
                lte: BigInt(600000),
              },
            },
          ]),
        },
      })
    );
  });

  it("should filter by burn status - has burns", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[0]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(
      request(app).get("/api/tokens/search?hasBurns=true")
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            { burnCount: { gt: 0 } },
          ]),
        },
      })
    );
  });

  it("should filter by burn status - no burns", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[1]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(
      request(app).get("/api/tokens/search?hasBurns=false")
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            { burnCount: 0 },
          ]),
        },
      })
    );
  });

  it("should sort by created date descending (default), with id as tie-breaker", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    await withTenant(request(app).get("/api/tokens/search"));

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      })
    );
  });

  it("should sort by total burned ascending", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    await withTenant(
      request(app).get("/api/tokens/search?sortBy=burned&sortOrder=asc")
    );

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ totalBurned: "asc" }],
      })
    );
  });

  it("should sort by supply", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    await withTenant(
      request(app).get("/api/tokens/search?sortBy=supply&sortOrder=desc")
    );

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ totalSupply: "desc" }],
      })
    );
  });

  it("should sort by name", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    await withTenant(
      request(app).get("/api/tokens/search?sortBy=name&sortOrder=asc")
    );

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ name: "asc" }],
      })
    );
  });

  it("should handle pagination correctly (deprecated page/offset flow)", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[1]]);
    vi.mocked(prisma.token.count).mockResolvedValue(50);

    const response = await withTenant(
      request(app).get("/api/tokens/search?page=2&limit=10")
    );

    expect(response.body.pagination).toEqual({
      page: 2,
      limit: 10,
      total: 50,
      totalPages: 5,
      hasNext: true,
      hasPrev: true,
      nextCursor: null,
      hasMore: false,
    });
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 10,
        take: 11,
      })
    );
  });

  it("should enforce max limit of 50", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    await withTenant(request(app).get("/api/tokens/search?limit=100"));

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 51,
      })
    );
  });

  it.each([
    ["non-numeric page", "page=abc"],
    ["zero page", "page=0"],
    ["negative limit", "limit=-5"],
    ["oversized limit", "limit=999"],
  ])("rejects %s before querying the database", async (_label, query) => {
    const response = await withTenant(
      request(app).get(`/api/tokens/search?${query}`)
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(prisma.token.findMany).not.toHaveBeenCalled();
    expect(prisma.token.count).not.toHaveBeenCalled();
  });

  it("should clamp page 0 to page 1", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const response = await withTenant(
      request(app).get("/api/tokens/search?page=0")
    );

    expect(response.status).toBe(200);
    expect(response.body.pagination.page).toBe(1);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 21,
      })
    );
  });

  it("should clamp a negative limit to 1", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const response = await withTenant(
      request(app).get("/api/tokens/search?limit=-5")
    );

    expect(response.status).toBe(200);
    expect(response.body.pagination.limit).toBe(1);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 2,
      })
    );
  });

  it("should return an empty page with the real total when there are no matches", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([]);
    vi.mocked(prisma.token.count).mockResolvedValue(0);

    const response = await withTenant(request(app).get("/api/tokens/search"));

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([]);
    expect(response.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
      nextCursor: null,
      hasMore: false,
    });
  });

  it("should return an empty page without a 500 when the offset exceeds the Prisma Int range", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([]);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    // page=200000000 * limit=20 = 4e9 > 2^31-1
    const response = await withTenant(
      request(app).get("/api/tokens/search?page=200000000&limit=20")
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data).toEqual([]);
    expect(response.body.pagination.page).toBe(200000000);
    expect(response.body.pagination.total).toBe(2);
    expect(response.body.pagination.hasPrev).toBe(true);
    expect(prisma.token.findMany).not.toHaveBeenCalled();
  });

  it("should treat a page number too large to parse as out of range, not page 1", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([]);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const hugePage = "9".repeat(400); // parseInt -> Infinity
    const response = await withTenant(
      request(app).get(`/api/tokens/search?page=${hugePage}`)
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([]);
    expect(response.body.pagination.page).toBe(Number.MAX_SAFE_INTEGER);
    expect(prisma.token.findMany).not.toHaveBeenCalled();
  });

  it("should still query the largest in-range offset", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([]);
    vi.mocked(prisma.token.count).mockResolvedValue(0);

    // skip = (107374182 - 1) * 20 = 2147483620 <= 2^31-1
    await withTenant(request(app).get("/api/tokens/search?page=107374182&limit=20"));

    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 2147483620, take: 21 })
    );
  });

  it("should clamp an oversized limit to 50", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const response = await withTenant(
      request(app).get("/api/tokens/search?limit=999")
    );

    expect(response.status).toBe(200);
    expect(response.body.pagination.limit).toBe(50);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 51,
      })
    );
  });

  it("should paginate by cursor on the created sort, returning a nextCursor when more results exist", async () => {
    // Service returns limit+1 rows so the route can detect hasMore.
    vi.mocked(prisma.token.findMany).mockResolvedValue([
      mockTokens[0],
      mockTokens[1],
    ]);
    vi.mocked(prisma.token.count).mockResolvedValue(5);

    const response = await withTenant(
      request(app).get("/api/tokens/search?limit=1")
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.pagination.hasMore).toBe(true);
    expect(typeof response.body.pagination.nextCursor).toBe("string");

    const decoded = JSON.parse(
      Buffer.from(response.body.pagination.nextCursor, "base64").toString(
        "utf-8"
      )
    );
    expect(decoded).toEqual({
      createdAt: mockTokens[0].createdAt.toISOString(),
      id: mockTokens[0].id,
    });
  });

  it("should apply the keyset WHERE condition when a cursor is supplied", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[1]]);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "2024-01-01T00:00:00.000Z", id: "1" })
    ).toString("base64");

    const response = await withTenant(
      request(app).get(`/api/tokens/search?cursor=${cursor}`)
    );

    expect(response.status).toBe(200);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            {
              OR: [
                { createdAt: { lt: new Date("2024-01-01T00:00:00.000Z") } },
                {
                  createdAt: new Date("2024-01-01T00:00:00.000Z"),
                  id: { lt: "1" },
                },
              ],
            },
          ]),
        },
      })
    );
    // Cursor mode bypasses `skip` entirely.
    expect(prisma.token.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ skip: expect.anything() })
    );
  });

  it("should reject a cursor combined with a non-created sortBy", async () => {
    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "2024-01-01T00:00:00.000Z", id: "1" })
    ).toString("base64");

    const response = await withTenant(
      request(app).get(`/api/tokens/search?cursor=${cursor}&sortBy=name`)
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
  });

  it("should reject a malformed cursor", async () => {
    const response = await withTenant(
      request(app).get("/api/tokens/search?cursor=not-valid-base64-json")
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
  });

  it("should reject a cursor whose createdAt is not a valid date", async () => {
    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "not-a-date", id: "1" })
    ).toString("base64");

    const response = await withTenant(
      request(app).get(`/api/tokens/search?cursor=${encodeURIComponent(cursor)}&limit=7`)
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(prisma.token.findMany).not.toHaveBeenCalled();
  });

  it("should reject a cursor without a non-empty id", async () => {
    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "2024-01-01T00:00:00.000Z", id: "" })
    ).toString("base64");

    const response = await withTenant(
      request(app).get(`/api/tokens/search?cursor=${encodeURIComponent(cursor)}&limit=8`)
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(prisma.token.findMany).not.toHaveBeenCalled();
  });

  it("should resume the next page strictly after the keyset position returned as nextCursor", async () => {
    // Page 1: limit=1 fetches 2 rows, so the route emits a nextCursor at the first row.
    vi.mocked(prisma.token.findMany).mockResolvedValueOnce([
      mockTokens[0],
      mockTokens[1],
    ]);
    vi.mocked(prisma.token.count).mockResolvedValueOnce(2);

    const page1 = await withTenant(
      request(app).get("/api/tokens/search?limit=1&sortOrder=asc")
    );
    expect(page1.status).toBe(200);
    const nextCursor: string = page1.body.pagination.nextCursor;
    expect(nextCursor).toEqual(expect.any(String));

    // A token inserted after page 1 with a newer createdAt does not change the
    // keyset position, so page 2 resumes strictly after the page-1 row.
    vi.mocked(prisma.token.findMany).mockResolvedValueOnce([mockTokens[1]]);
    vi.mocked(prisma.token.count).mockResolvedValueOnce(3);

    const page2 = await withTenant(
      request(app).get(
        `/api/tokens/search?limit=1&sortOrder=asc&cursor=${encodeURIComponent(nextCursor)}`
      )
    );

    expect(page2.status).toBe(200);
    expect(page2.body.data.map((t: { id: string }) => t.id)).toEqual(["2"]);
    expect(prisma.token.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            {
              OR: [
                { createdAt: { gt: mockTokens[0].createdAt } },
                { createdAt: mockTokens[0].createdAt, id: { gt: "1" } },
              ],
            },
          ]),
        },
      })
    );
    expect(prisma.token.findMany).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ skip: expect.anything() })
    );
  });

  it("should convert BigInt to string in response", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[0]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(request(app).get("/api/tokens/search"));

    expect(typeof response.body.data[0].totalSupply).toBe("string");
    expect(typeof response.body.data[0].initialSupply).toBe("string");
    expect(typeof response.body.data[0].totalBurned).toBe("string");
    expect(response.body.data[0].totalSupply).toBe("1000000");
  });

  it("should return validation error for invalid parameters", async () => {
    const response = await withTenant(
      request(app).get("/api/tokens/search?sortBy=invalid")
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.message).toBe("Invalid parameters");
  });

  it("should return the standard error envelope for query validation failures", async () => {
    const response = await withTenant(
      request(app).get("/api/tokens/search?sortBy=invalid")
    );

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid parameters",
      },
    });
    expect(Array.isArray(response.body.error.details)).toBe(true);
    expect(typeof response.body.timestamp).toBe("string");
  });

  it("should return validation error for invalid date format", async () => {
    const response = await withTenant(
      request(app).get("/api/tokens/search?startDate=not-a-date")
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
  });

  it("should return validation error for invalid supply format", async () => {
    const response = await withTenant(
      request(app).get("/api/tokens/search?minSupply=abc")
    );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
  });

  it("should accept filters at their bounds and pass them to the query", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([]);
    vi.mocked(prisma.token.count).mockResolvedValue(0);

    const q = "a".repeat(100);
    const maxSupply = "9223372036854775807"; // BIGINT max
    const response = await withTenant(
      request(app).get(`/api/tokens/search?q=${q}&minSupply=0&maxSupply=${maxSupply}`)
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    const where = vi.mocked(prisma.token.findMany).mock.calls[0][0]!.where as any;
    expect(where.AND).toContainEqual({ totalSupply: { gte: BigInt(0), lte: BigInt(maxSupply) } });
  });

  it("should reject a q filter longer than 100 characters before querying", async () => {
    const response = await withTenant(
      request(app).get(`/api/tokens/search?q=${"a".repeat(101)}`)
    );

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: "VALIDATION_ERROR", message: "Invalid parameters" },
    });
    expect(prisma.token.findMany).not.toHaveBeenCalled();
    expect(prisma.token.count).not.toHaveBeenCalled();
  });

  it.each([
    ["minSupply", "9223372036854775808"], // BIGINT max + 1
    ["maxSupply", "9223372036854775808"],
    ["maxSupply", "99999999999999999999999"], // 23 digits
  ])("should reject an out-of-range %s=%s before querying", async (param, value) => {
    const response = await withTenant(
      request(app).get(`/api/tokens/search?${param}=${value}`)
    );

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
    expect(prisma.token.findMany).not.toHaveBeenCalled();
    expect(prisma.token.count).not.toHaveBeenCalled();
  });

  it("should combine multiple filters within tenant scope", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue([mockTokens[0]]);
    vi.mocked(prisma.token.count).mockResolvedValue(1);

    const response = await withTenant(
      request(app).get(
        "/api/tokens/search?q=test&hasBurns=true&minSupply=100000"
      )
    );

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(prisma.token.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            { creator: TENANT_ID },
            { OR: expect.any(Array) },
            { burnCount: { gt: 0 } },
            { totalSupply: expect.objectContaining({ gte: BigInt(100000) }) },
          ]),
        },
      })
    );
  });

  it("should handle database errors gracefully", async () => {
    vi.mocked(prisma.token.findMany).mockRejectedValue(
      new Error("Database connection failed")
    );

    const response = await withTenant(request(app).get("/api/tokens/search"));

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
    expect(response.body.error.message).toBe("Internal server error");
  });

  it("should include applied filters in response", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    const response = await withTenant(
      request(app).get(
        "/api/tokens/search?q=test&sortBy=burned&sortOrder=desc"
      )
    );

    expect(response.body.filters).toEqual({
      q: "test",
      creator: undefined,
      startDate: undefined,
      endDate: undefined,
      minSupply: undefined,
      maxSupply: undefined,
      hasBurns: undefined,
      sortBy: "burned",
      sortOrder: "desc",
      cursor: undefined,
    });
  });

  it("should use cache for repeated requests (per tenant)", async () => {
    vi.mocked(prisma.token.findMany).mockResolvedValue(mockTokens);
    vi.mocked(prisma.token.count).mockResolvedValue(2);

    // First request
    const response1 = await withTenant(
      request(app).get("/api/tokens/search?q=test")
    );
    expect(response1.body.cached).toBeUndefined();

    // Second request (should be cached)
    const response2 = await withTenant(
      request(app).get("/api/tokens/search?q=test")
    );
    expect(response2.body.cached).toBe(true);

    // Prisma should only be called once
    expect(prisma.token.findMany).toHaveBeenCalledTimes(1);
  });
});

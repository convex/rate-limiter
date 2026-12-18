/**
 * @vitest-environment jsdom
 */

import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { useRateLimit, type GetRateLimitValueQuery } from "./index.js";
import { renderHook, act } from "@testing-library/react";
import { useQuery, useConvex } from "convex/react";
import type { GetValueReturns } from "../shared.js";

// Type for the useRateLimit args to match what's in react.ts

vi.mock("convex/react", () => ({
  useQuery: vi.fn(),
  useConvex: vi.fn(),
}));

const mockedUseQuery = vi.mocked(useQuery);
const mockedUseConvex = vi.mocked(useConvex);

describe("useRateLimit", () => {
  beforeEach(() => {
    // Mock useConvex to return a mock convex client
    mockedUseConvex.mockReturnValue({
      mutation: vi.fn().mockResolvedValue(Date.now()),
    } as unknown as ReturnType<typeof useConvex>);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  test("returns correct status when rate limit is available", () => {
    const mockQuery = {} as GetRateLimitValueQuery;
    const mockRateLimitData: GetValueReturns = {
      value: 8,
      ts: Date.now(),
      shard: 0,
      config: {
        kind: "token bucket",
        rate: 10,
        period: 60000,
      },
    };

    mockedUseQuery.mockReturnValue(mockRateLimitData);

    const { result } = renderHook(() => useRateLimit(mockQuery));

    expect(result.current.status?.ok).toBe(true);
    expect(result.current.status?.retryAt).toBeUndefined();
    expect(result.current.check()?.value).toBeCloseTo(8, 1);
  });

  test("returns correct status when rate limit is exceeded", () => {
    const mockQuery = {} as GetRateLimitValueQuery;
    const now = Date.now();
    const mockRateLimitData: GetValueReturns = {
      value: 0,
      ts: now,
      shard: 0,
      config: {
        kind: "token bucket",
        rate: 10,
        period: 60000,
      },
    };

    mockedUseQuery.mockReturnValue(mockRateLimitData);

    const { result } = renderHook(() => useRateLimit(mockQuery));

    expect(result.current.status?.ok).toBe(false);
    expect(result.current.status?.retryAt).toBeDefined();
    expect(result.current.check()?.value).toBeCloseTo(0, 1);
  });

  test("samples time after render and wakes at the requested token count", () => {
    vi.useFakeTimers();
    const start = Date.now();
    mockedUseQuery.mockReturnValue({
      value: 0,
      ts: start,
      shard: 0,
      config: { kind: "token bucket", rate: 3, period: 1000 },
    });
    const query = {} as GetRateLimitValueQuery;
    const clock = vi.spyOn(Date, "now");
    const renderReads: number[] = [];
    const { result, rerender, unmount } = renderHook(
      (count: number) => {
        const before = clock.mock.calls.length;
        const limit = useRateLimit(query, { count });
        renderReads.push(clock.mock.calls.length - before);
        return limit;
      },
      { initialProps: 1 },
    );
    expect(result.current.status?.ok).toBe(false);
    act(() => vi.advanceTimersByTime(100));
    rerender(2);
    expect(result.current.status?.retryAt).toBeCloseTo(start + 2000 / 3);
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(566));
    expect(result.current.status?.ok).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.status?.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(renderReads.every((reads) => reads === 0)).toBe(true);
    clock.mockRestore();
    unmount();
  });

  test("cancels a pending retry when the query changes or unmounts", () => {
    vi.useFakeTimers();
    const query = {} as GetRateLimitValueQuery;
    const data: GetValueReturns = {
      value: 0,
      ts: Date.now(),
      shard: 0,
      config: { kind: "fixed window", rate: 1, period: 1000 },
    };
    mockedUseQuery.mockReturnValue(data);
    const { result, rerender, unmount } = renderHook(() => useRateLimit(query));
    expect(result.current.status?.ok).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    mockedUseQuery.mockReturnValue(undefined);
    rerender();
    expect(result.current.status).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(1500));
    mockedUseQuery.mockReturnValue(data);
    rerender();
    expect(result.current.status?.ok).toBe(true);
    mockedUseQuery.mockReturnValue({ ...data, ts: Date.now() });
    rerender();
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("handles clock skew correctly", () => {
    vi.useFakeTimers();

    const mockQuery = {} as GetRateLimitValueQuery;
    const serverTime = Date.now() + 5000; // Server is 5 seconds ahead
    const mockRateLimitData: GetValueReturns = {
      value: 5,
      ts: serverTime,
      shard: 0,
      config: {
        kind: "token bucket",
        rate: 10,
        period: 60000,
      },
    };

    mockedUseQuery.mockReturnValue(mockRateLimitData);

    const { result } = renderHook(() => useRateLimit(mockQuery));

    act(() => {
      vi.runAllTimers();
    });

    expect(result.current.status?.ok).toBe(true);

    const checkResult = result.current.check(undefined, 6);
    expect(checkResult?.retryAt).toBeDefined();

    const expectedRetryTime = serverTime + (6 - 5) / (10 / 60000);
    expect(checkResult?.retryAt).toBeCloseTo(expectedRetryTime, -2);

    vi.useRealTimers();
  });

  test("handles fixed window rate limits correctly", () => {
    const mockQuery = {} as GetRateLimitValueQuery;
    const now = Date.now();
    const windowStart = now - 30000; // Window started 30 seconds ago
    const mockRateLimitData: GetValueReturns = {
      value: 2,
      ts: windowStart,
      shard: 0,
      config: {
        kind: "fixed window",
        rate: 10,
        period: 60000,
      },
    };

    mockedUseQuery.mockReturnValue(mockRateLimitData);

    const { result } = renderHook(() => useRateLimit(mockQuery));

    expect(result.current.status?.ok).toBe(true);

    // For fixed window, when there are tokens available, retryAt should still be defined
    // because it indicates when the next window starts
    const checkResult = result.current.check(undefined, 12); // Request more than available
    expect(checkResult?.retryAt).toBeDefined();

    const expectedRetryTime = windowStart + 60000;
    expect(checkResult?.retryAt).toBeCloseTo(expectedRetryTime, -2);
  });
});

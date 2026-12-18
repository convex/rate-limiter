import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useConvex } from "convex/react";
import type { FunctionReference } from "convex/server";
import {
  calculateRateLimit,
  type GetValueArgs,
  type GetValueReturns,
  type RateLimitConfig,
} from "../shared.js";

export type UseRateLimitOptions = {
  name?: string;
  key?: string;
  count?: number;
  sampleShards?: number;
  getServerTimeMutation?: GetServerTimeMutation;
  config?: RateLimitConfig;
};

export type GetRateLimitValueQuery = FunctionReference<
  "query",
  "public",
  GetValueArgs,
  GetValueReturns
>;

export type GetServerTimeMutation = FunctionReference<
  "mutation",
  "public",
  Record<string, never>,
  number
>;

/**
 * A hook for using rate limits in React components.
 * This hook provides information about the current rate limit status,
 * including the ability to check if an action is allowed and when it can be retried.
 *
 * @param getRateLimitQuery The query function returned by rateLimiter.getter().getRateLimit
 * @param getServerTimeMutation A mutation that returns the current server time (Date.now())
 * @param sampleShards Optional number of shards to sample (default: 1)
 * @returns An object containing:
 *   - status: The current status of the rate limit (ok, retryAt), undefined
 *     until the query has loaded and the effect has sampled the clock.
 *     If the rate limit value is below the count (or 0 if unspecified), the
 *     retryAt will be set to the time when the client can retry.
 *   - check: Pass a timestamp during render. Outside render, omitting it
 *     checks the rate limit at the current time.
 */
export function useRateLimit(
  getRateLimitValueQuery: GetRateLimitValueQuery,
  opts?: UseRateLimitOptions,
) {
  // This is the offset between the client and server time.
  // clientTime + timeOffset = serverTime
  const [timeOffset, setTimeOffset] = useState<number>(0);

  const convex = useConvex();

  const { getServerTimeMutation, count, ...args } = opts ?? {};
  useEffect(() => {
    if (!getServerTimeMutation) return;
    const clientTime = Date.now();
    void convex
      .mutation(getServerTimeMutation, {})
      .then((serverTime: number) => {
        const latency = Date.now() - clientTime;
        setTimeOffset(serverTime - clientTime - latency / 2);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convex, !!getServerTimeMutation]);

  // Based on server time
  const rateLimitData = useQuery(getRateLimitValueQuery, {
    name: args.name,
    key: args.key,
    sampleShards: args.sampleShards,
    config: args.config,
  });

  // Takes in and exposes client time
  const check = useCallback(
    (ts?: number, count?: number) => {
      if (!rateLimitData) return undefined;

      const clientTime = ts ?? Date.now();
      const serverTime = clientTime + timeOffset;
      const value = calculateRateLimit(
        rateLimitData,
        rateLimitData.config,
        serverTime,
        count,
      );
      return {
        value: value.value,
        ts: value.ts - timeOffset,
        config: rateLimitData.config,
        shard: rateLimitData.shard,
        ok: value.value >= 0,
        retryAt: value.retryAfter
          ? serverTime + value.retryAfter - timeOffset
          : undefined,
      };
    },
    [rateLimitData, timeOffset],
  );

  const [sample, setSample] = useState<{
    check: typeof check;
    count: number;
    status: { ok: true; retryAt: undefined } | { ok: false; retryAt: number };
  }>();
  const requested = count ?? 1;

  // Sample the clock after commit and again when the next token is due.
  // A new query result, count, or clock offset invalidates the old timer.
  useEffect(() => {
    if (!rateLimitData) return;
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      const time = Date.now();
      const value = check(time, requested);
      if (!value) return;
      const { retryAt } = value;
      setSample({
        check,
        count: requested,
        status:
          retryAt === undefined
            ? { ok: true, retryAt }
            : { ok: false, retryAt },
      });
      if (retryAt !== undefined) {
        // Round up fractional refills and stay within the browser timer limit.
        timer = setTimeout(
          update,
          Math.min(Math.ceil(retryAt - time), 2 ** 31 - 1),
        );
      }
    }
    update();
    return () => clearTimeout(timer);
  }, [rateLimitData, check, requested]);

  // Never report a status calculated for a previous query or count.
  const status =
    sample?.check === check && sample.count === requested
      ? sample.status
      : undefined;
  return useMemo(() => ({ status, check }), [status, check]);
}

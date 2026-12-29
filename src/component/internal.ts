import { ConvexError, type Infer } from "convex/values";
import {
  calculateRateLimit,
  configValidator,
  type CreditRequest,
  type RateLimitArgs,
  type RateLimitError,
  type RateLimitReturns,
} from "../shared.js";
import type { Doc } from "./_generated/dataModel.js";
import type { DatabaseReader } from "./_generated/server.js";

// If there are only two shards, it's not really worth checking them both
// since it'd introduce a read dependency on all shards anyways.
export const MIN_CHOOSE_TWO = 3;

/**
 * Pick two distinct shards at random.
 */
export function getTwoRandomShards(shards: number): [number, number] {
  const one = Math.floor(Math.random() * shards);
  const two = (one + 1 + Math.floor(Math.random() * (shards - 1))) % shards;
  return [one, two];
}

export async function checkRateLimitOrThrow(
  db: DatabaseReader,
  args: RateLimitArgs,
) {
  const result = await checkRateLimitSharded(db, args);
  if (result.status.retryAfter && args.throws) {
    throw new ConvexError({
      kind: "RateLimited",
      name: args.name,
      retryAfter: result.status.retryAfter,
    } satisfies RateLimitError);
  }
  return result;
}

async function checkRateLimitSharded(
  db: DatabaseReader,
  args: RateLimitArgs,
): Promise<{
  status: RateLimitReturns;
  updates: {
    existing: Doc<"rateLimits"> | null;
    value: number;
    ts: number;
    shard: number;
  }[];
}> {
  validateRequest(args);
  const unshardedConfig = configWithDefaults(args.config);
  const { shards } = unshardedConfig;
  const config = shardConfig(unshardedConfig, shards);
  const shardArgs = { ...args, config };
  const [oneShard, twoShard] = getTwoRandomShards(shards);
  const one = await checkShard(db, shardArgs, oneShard);
  if (!one.existing || shards < MIN_CHOOSE_TWO) return returnSingle(one);
  // Find another shard to check
  const two = await checkShard(db, shardArgs, twoShard);
  if (one.status.ok && !two.status.ok) {
    return returnSingle(one);
  } else if (!one.status.ok && two.status.ok) {
    return returnSingle(two);
  } else if (one.status.ok && two.status.ok) {
    return returnSingle(one.value > two.value ? one : two);
  }
  if (one.status.ok || two.status.ok) {
    throw new Error("Unreachable");
  }

  // Neither worked out on their own. Try combined.
  const count = args.count ?? 1;
  // Adding count since it was subtracted from both values.
  const balance = one.value + two.value + count;
  const oneShared = _checkRateLimitInternal(
    one.existing,
    config,
    // Calculated so they both end up with the same value, to help balance.
    one.value + count - balance / 2,
    args.reserve,
  );
  const twoShared = _checkRateLimitInternal(
    two.existing,
    config,
    two.value + count - balance / 2,
    args.reserve,
  );
  if (!oneShared.status.ok && !twoShared.status.ok) {
    // Still didn't work, wait until there's enough combined capacity.
    return {
      status: {
        ok: false,
        retryAfter: Math.max(
          oneShared.status.retryAfter,
          twoShared.status.retryAfter,
        ),
      } as const,
      updates: [],
    };
  }
  // Rare / impossible for one to be ok and another not - maybe float rounding?
  const ok = oneShared.status.ok && twoShared.status.ok;
  const updates = ok
    ? [
        {
          value: oneShared.value,
          ts: oneShared.ts,
          existing: one.existing,
          shard: one.shard,
        },
        {
          value: twoShared.value,
          ts: twoShared.ts,
          existing: two.existing,
          shard: two.shard,
        },
      ]
    : [];
  if (!oneShared.status.retryAfter && !twoShared.status.retryAfter) {
    // It succeeded without any reserve capacity
    return { status: { ok: true, retryAfter: undefined }, updates };
  }
  const retryAfter = Math.max(
    oneShared.status.retryAfter ?? 0,
    twoShared.status.retryAfter ?? 0,
  );
  return { status: { ok, retryAfter }, updates };
}

/**
 * Apply a credit to a shard, capping by the shard's max capacity.
 */
export function creditShard(
  currentValue: number,
  creditCount: number,
  config: Infer<typeof configValidator>,
) {
  const max = config.capacity ?? config.rate;
  // Do not take capacity away from a limit with capacity over the max.
  const maxPossibleCredit = Math.max(max - currentValue, 0);
  const credited = Math.min(maxPossibleCredit, creditCount);
  return { value: currentValue + credited, credited };
}

/**
 * Work out which shards a credit should land on. Two shards are picked at
 * random and the credit is split to help balance the resulting values of the shards. This avoids taking
 * a read dependency on every shard. Excess credits are discarded.
 */
export async function creditRateLimitSharded(
  db: DatabaseReader,
  args: CreditRequest,
) {
  const { count } = args;
  validateCredit(args.name, count);
  const unshardedConfig = configWithDefaults(args.config);
  const { shards } = unshardedConfig;
  validateShards(shards);
  const config = shardConfig(unshardedConfig, shards);
  const now = Date.now();

  const [oneShard, twoShard] = getTwoRandomShards(shards);
  const oneDoc = await getShard(db, args.name, args.key, oneShard);
  const one = oneDoc && {
    doc: oneDoc,
    ...calculateRateLimit(oneDoc, config, now),
  };
  if (shards < MIN_CHOOSE_TWO) return creditSingle(one, count, config);
  const twoDoc = await getShard(db, args.name, args.key, twoShard);
  const two = twoDoc && {
    doc: twoDoc,
    ...calculateRateLimit(twoDoc, config, now),
  };
  // A shard with no document is already at capacity, so there's nothing to
  // give back to it.
  if (!one || !two) return creditSingle(one ?? two, count, config);

  // Try to balance the shards
  if (one.value + count <= two.value) {
    return creditSingle(one, count, config);
  }
  if (two.value + count <= one.value) {
    return creditSingle(two, count, config);
  }
  // Split the credit so both shards end up with the same value.
  const balance = one.value + two.value + count;
  return [
    ...creditSingle(one, balance / 2 - one.value, config),
    ...creditSingle(two, balance / 2 - two.value, config),
  ];
}

function creditSingle(
  shard: { doc: Doc<"rateLimits">; value: number; ts: number } | null,
  count: number,
  config: Infer<typeof configValidator>,
) {
  if (!shard) return [];
  const { value, credited } = creditShard(shard.value, count, config);
  return credited > 0 ? [{ doc: shard.doc, value, ts: shard.ts }] : [];
}

/**
 * A credit can only ever give capacity back, never take it away.
 */
export function validateCredit(name: string, count: number) {
  if (count < 0) {
    throw new Error(`Rate limit ${name} credit count ${count} is negative`);
  }
  validateCount(name, count);
}

/**
 * A count has to be a number the limit can do arithmetic with. A negative
 * count would hand capacity back, and NaN would be stored as the limit's
 * value, where it passes every comparison from then on.
 */
export function validateCount(name: string, count: number) {
  if (!Number.isFinite(count) || count < 0) {
    throw new Error(
      `Rate limit ${name} count ${count} must be a finite number >= 0.`,
    );
  }
}

export function configWithDefaults(config: Infer<typeof configValidator>) {
  return {
    ...config,
    shards: Math.round(config.shards || 1),
    capacity: config.capacity ?? config.rate,
  };
}

function validateShards(shards: number) {
  if (shards <= 0) {
    throw new Error("Shards must be a positive number");
  }
}

// Sanity check that this could ever be satisfied
function validateRequest(args: RateLimitArgs) {
  const config = configWithDefaults(args.config);
  const { shards, capacity } = config;
  validateShards(shards);
  // One shard serves the request, or two combined when there are enough of them.
  const shardFactor = shards < MIN_CHOOSE_TWO ? shards : shards / 2;
  const max = capacity / shardFactor;
  const count = args.count ?? 1;
  validateCount(args.name, count);
  if (args.reserve) {
    if (config.maxReserved !== undefined) {
      const maxReserved = config.maxReserved / shardFactor;
      if (count > max + maxReserved) {
        throw new Error(
          `Rate limit ${args.name} count ${count} exceeds ${(max + maxReserved).toFixed(2)}` +
            shardAdvice(shards, shardFactor, max + maxReserved, count),
        );
      }
    }
  } else if (count > max) {
    throw new Error(
      `Rate limit ${args.name} count ${count} exceeds ${max}` +
        shardAdvice(shards, shardFactor, max, count),
    );
  }
}

function shardAdvice(
  shards: number,
  shardFactor: number,
  max: number,
  count: number,
) {
  if (shards === 1) return ".";
  // With no capacity at all, neither of these would help.
  if (max <= 0) return ` per ${shards} shards.`;
  // Scaling everything together keeps the average rate the same.
  const scale =
    `multiply rate and period (and capacity and maxReserved, if set) by at ` +
    `least ${Math.ceil(count / max)}.`;
  return (
    ` per ${shards} shards. To allow it, ` +
    (count <= max * shardFactor ? `use fewer shards, or ${scale}` : scale)
  );
}

function returnSingle(result: Awaited<ReturnType<typeof checkShard>>) {
  const { status, ...update } = result;
  return { status, updates: status.ok ? [update] : [] };
}

async function checkShard(
  db: DatabaseReader,
  args: RateLimitArgs,
  shard: number,
) {
  const existing = await getShard(db, args.name, args.key, shard);
  const { config, count, reserve } = args;
  const result = _checkRateLimitInternal(existing, config, count, reserve);
  return { ...result, shard, existing };
}

export async function getShard(
  db: DatabaseReader,
  name: string,
  key: string | undefined,
  shard: number,
) {
  return db
    .query("rateLimits")
    .withIndex("name", (q) =>
      q.eq("name", name).eq("key", key).eq("shard", shard),
    )
    .unique();
}

function shardConfig(config: Infer<typeof configValidator>, shards: number) {
  if (shards === 1) return config;
  const sharded = { ...config };
  sharded.rate /= shards;
  if (sharded.capacity) {
    sharded.capacity /= shards;
  }
  if (sharded.maxReserved) {
    sharded.maxReserved /= shards;
  }
  return sharded;
}

// exported for testing only
export function _checkRateLimitInternal(
  existing: { value: number; ts: number } | null,
  config: Infer<typeof configValidator>,
  count: number = 1,
  reserve: boolean = false,
) {
  const now = Date.now();
  const { value, ts, retryAfter } = calculateRateLimit(
    existing,
    config,
    now,
    count,
  );
  // Past what a float can hold there's nothing left to compare or store.
  // (`retryAfter` may be infinite: a limit with rate 0 never refills.)
  if (!Number.isFinite(value) || !Number.isFinite(ts)) {
    throw new Error(`Rate limit count ${count} is too large to track.`);
  }

  if (value < 0) {
    if (
      !reserve ||
      (config.maxReserved !== undefined && -value > config.maxReserved)
    ) {
      return {
        status: { ok: false, retryAfter: retryAfter! } as const,
        value,
        ts,
      };
    }
  }
  return { status: { ok: true, retryAfter } as const, value, ts };
}

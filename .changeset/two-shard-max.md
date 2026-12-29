---
"@convex-dev/rate-limiter": patch
---

With `shards: 2`, a `count` above one shard's capacity now throws, like other
counts that can never succeed, instead of returning a `retryAfter` forever. The
error for sharded limits also says how to change the config. (#97)

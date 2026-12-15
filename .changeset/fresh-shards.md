---
"@convex-dev/rate-limiter": patch
---

With three or more shards, a fresh or reset limit can now combine two shards to
serve a request that exceeds one shard's capacity (#95).

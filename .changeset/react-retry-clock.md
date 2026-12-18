---
"@convex-dev/rate-limiter": patch
---

Compute `useRateLimit` status after render and refresh it at the retry deadline. Status stays undefined until the hook has checked the current query result and count.

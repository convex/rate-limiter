---
"@convex-dev/rate-limiter": patch
---

Reject a `count` that isn't a finite number of at least 0, honor
`maxReserved: 0`, and treat a stored value that isn't finite as a full limit
(#92).

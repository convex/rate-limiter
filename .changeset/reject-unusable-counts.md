---
"@convex-dev/rate-limiter": minor
---

Reject a `count` that isn't a finite number of at least 0, honor
`maxReserved: 0`, and treat a stored value that isn't finite as a full limit
(#92).

A negative `count` used to give capacity back and now throws. If your `count`
can be negative, only make the call when it's positive. To give capacity back on
purpose, use `credit`.

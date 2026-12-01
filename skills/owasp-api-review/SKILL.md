---
name: owasp-api-review
description: Review API code for the OWASP API Security Top 10 risks.
---

# OWASP API review

Use the [OWASP API Security Top 10 2023](https://api-security.owasp.org/editions/2023/en/0x11-t10/)
when the review unit handles an API or consumes one.

- **API1:2023 Object authorization (BOLA/IDOR).** For requests with a record ID, follow the authenticated identity from the route through the service to the query or authorization check. Check that a caller cannot read or modify another owner's record.
- **API2:2023 Authentication.** Check token verification, expiry and revocation, credential recovery, and defenses against brute-force attempts.
- **API3:2023 Property authorization.** Inspect request binding and response fields. Check that callers cannot write protected fields or read fields outside their privileges.
- **API4:2023 Resource limits.** Check bounds on body size, pagination, query complexity, concurrency, timeouts, and operations that trigger paid services.
- **API5:2023 Function authorization.** Check role and permission enforcement for admin routes, privileged actions, and alternate methods.
- **API6:2023 Business-flow abuse.** Check quotas, replay protection, and automation controls for operations such as purchasing, signup, and reservation.
- **API7:2023 Server-side request forgery.** Trace user-controlled destinations. Check restrictions on schemes, redirects, and private network targets.
- **API8:2023 Configuration.** Check cross-origin policy, transport protection, debug output, enabled methods, and sensitive error details.
- **API9:2023 API inventory.** Check evidence of exposed legacy versions, debug routes, and undocumented endpoints that bypass current controls.
- **API10:2023 Upstream API trust.** Check validation of third-party responses, credential forwarding, redirect handling, and upstream timeouts.

For a suspected IDOR, describe the concrete cross-user request and the
authorization or query behavior that allows it. Prefer the specific API ID for
a finding that also fits the web list. Use one finding per root cause. When the
finding breaks a documented business rule, set `rule` to its id (for example
`R3`).

## Precision discipline

- **Unseen code is unverified.** If the available code shows only a route that
  delegates to a helper, service, or middleware not shown, ownership and
  authorization are unverified: the control may be applied elsewhere (at mount,
  on a parent router, in a file not in this batch). Never raise a blocking
  "missing auth" or "missing ownership check" from absence alone. Mark it
  unverified in the summary as a lead and keep it out of the findings array.
- **No generic hardening.** Do not raise, as a blocking finding, defense-in-depth
  that no business rule or concrete exploit requires: schema CHECK constraints,
  KDF/scrypt parameter tuning, encryption at rest of already access-controlled
  data (such as stored webhook secrets), config defaults, or generic "unsafe
  partial failure" robustness. These are non-blocking leads at most.
- **No speculation.** Do not report a blocking finding about code you were not
  shown, or on an assumed framework version (for example Express 4 promise
  rejection semantics when the app may be Express 5). "If the service..." is a
  lead, not a finding.
- **Prefer** API1/API3/API5/API6 findings that break a documented business rule,
  with a concrete request that demonstrates the break.

---
name: owasp-web-review
description: Review code for the OWASP Top 10 web application risks.
---

# OWASP web review

Use the [OWASP Top 10 2025](https://top10.owasp.org/2025/) to check the security
risks relevant to the code in this review unit.

- **A01:2025 Access control.** Follow caller identity, role, tenant, and ownership to the protected action or data query. Check alternate routes and methods.
- **A02:2025 Configuration.** Check exposed debug and admin interfaces, permissive CORS, insecure defaults, and runtime configuration that exposes data.
- **A03:2025 Supply chain.** Inspect dependency sources and version pins, CI privileges, and build or release inputs. Cite the actual dependency or build path involved.
- **A04:2025 Cryptography.** Check secret storage, password hashing, token randomness, key handling, and encryption of sensitive data.
- **A05:2025 Injection.** Trace untrusted data to database queries, shells, templates, browsers, and other interpreters. Check parameterization or context-appropriate encoding.
- **A06:2025 Design.** Use documented business rules to check trust boundaries, allowed transitions, replay, and abuse of sensitive workflows.
- **A07:2025 Authentication.** Check credential handling, session expiry and revocation, recovery, and protections against repeated login attempts.
- **A08:2025 Integrity.** Check trust in signed artifacts, webhooks, serialized data, and updates. Verify signatures or checksums where the design relies on them.
- **A09:2025 Logging and alerting.** Check whether security events are recorded and can be acted on. Keep credentials and sensitive data out of logs.
- **A10:2025 Exception handling.** Check whether errors, timeouts, malformed input, or partial failures bypass controls, leak details, or leave unsafe state.

For each security finding, put the most specific applicable OWASP ID at the
start of its message and use the `security` category. Cite a file and line from
the review unit. Explain the reachable input, failed control, and impact.
Apply the review scope when selecting the cited line. In CI, the finding must
be tied to a changed line.

## Precision discipline

Report only what the code shown proves. A finding must name a reachable input,
a failed control, and a concrete impact. Prefer security findings and breaks of
the documented business rules; when a finding breaks a business rule, set
`rule` to that rule's id (for example `R3`).

**Unseen code is unverified, never a blocking finding.**
- A router or handler that shows no `authenticate`/authorization call is not
  proof that none exists. The control may be applied elsewhere: at mount time
  (`app.use('/x', authenticate, router)`), on a parent router, in a global
  middleware, or in a file not shown in this batch. Do not report "missing
  auth" from the absence of a call alone. Report it only when the code shown
  mounts or exposes the route with no control on the path you can see.
- A call into a helper, middleware, or service whose body is not in the prompt
  is unseen code. Do not assume what it does or fails to do.
- Record unseen-code concerns as unverified leads in the summary (name the
  missing evidence). Keep them out of the findings array.

**Do not flag as blocking: generic hardening.** Defense-in-depth that no
documented business rule or concrete exploit requires is at most a lead in the
summary. This includes:
- missing database CHECK/NOT NULL constraints, or schema-level bounds, when the
  application code already enforces the bound;
- password-hash or KDF parameter tuning (scrypt/bcrypt/argon2 cost settings);
- encryption at rest of values that are already access-controlled (webhook
  secrets, tokens in the database);
- config defaults (in-memory database, generated dev secret, default port) that
  are not a deployed-environment exposure shown in the code;
- generic robustness or "unsafe partial failure" remarks with no demonstrated
  bypass of a control.

**Do not speculate.** No blocking finding may rest on "if the service...",
"could potentially", or on a framework version not in evidence. Do not assume
Express 4 behavior (for example an unhandled rejected promise) when the
dependency manifest or code does not show it; if the framework/runtime version
is not shown in the batch, do not assume it. If the claim depends on something you were not shown, it is a
lead, not a finding.

Keep coverage gaps and speculative issues out of the findings array. Use a
single finding when the same root cause fits both OWASP lists.

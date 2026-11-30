# Benchmark

Intentionally vulnerable apps with known answers, to measure how well
OpenCodeReviewer finds real vulnerabilities (recall) without flagging safe
code (precision). Roadmap tasks P1-02 to P1-06.

> **Warning:** the `vulnerable/` apps contain deliberate security bugs. Run
> them only on your own machine or in a sandbox, never on a public address.

## Layout

```
benchmark/
  cases/<name>/
    fixed/              the app with every vulnerability fixed
    vulnerable/         the same app with the vulnerabilities planted
    ground-truth.json   what differs, and why (the answers)
    exploits/<ID>.js    proof for each vulnerability
  lib/check-case.js     consistency checker
  lib/run-exploit.js    runs one proof against one version
  test/                 checker, both versions' own tests, every proof, blind prompts
```

Each app is a normal project: source, its own tests and a `BUSINESS_LOGIC.md`
with numbered rules (R1, R2 …) that the reviewer receives as context.
Nothing inside `fixed/` or `vulnerable/` hints at the answers. The ground
truth and any exploit tests live outside the app folders.

```bash
cd benchmark
npm install
npm test          # checker + both versions' own tests
npm run check     # checker only
```

Review a case with the CLI from the repository root:

```bash
node src/cli.js scan benchmark/cases/shop/vulnerable --dry-run
node src/cli.js scan benchmark/cases/shop/vulnerable
```

## Rules for a case

`lib/check-case.js` enforces these on every case:

1. **The ground truth describes the whole difference.** Every line that
   differs between `fixed/` and `vulnerable/` lies inside a vulnerability's
   location, and every vulnerability has a location on a changed line.
2. **Decoys are identical in both versions.** A decoy is safe code that looks
   vulnerable. It measures false positives, so it must not change.
3. **Locations exist.** Files and line ranges point into the vulnerable version
   (decoys: into both).
4. **No hints.** The app folders do not contain words such as "vulnerable",
   "exploit", "insecure", a CWE or OWASP ID, or a ground-truth ID.

Both versions must also pass the app's own tests: a planted bug keeps the
app working, as in real code.

## Proofs

Each vulnerability has a proof in `exploits/<ID>.js` that attacks the app
through its HTTP API only, like an outside attacker. `npm test` runs every
proof against both versions in separate processes: it must succeed on
`vulnerable/` and fail on `fixed/`. An entry that cannot be proven by a test
(such as a timing leak) says why in `noProof` instead.

```bash
node lib/run-exploit.js cases/shop/exploits/SHOP-04.js cases/shop/vulnerable
# {"succeeded":true,"detail":"cancelled"}
```

## Blind review

The reviewer must not learn which version it is reviewing. Only paths
relative to the scanned folder reach the model, so the folder names
`fixed`/`vulnerable` never appear in a prompt; `test/blind.test.js` builds
the real prompts for both versions with the tool's own batching and fails if
a path, a file or a context file names the version or hints at the answers.
The evaluation scripts (P1-03) also scan a copy of each version in a fresh
temporary folder, so no ground truth, proof or sibling version is nearby.

## Ground truth format

```jsonc
{
  "case": "shop",
  "fixed": "fixed",
  "vulnerable": "vulnerable",
  "rules": "BUSINESS_LOGIC.md",
  "vulnerabilities": [
    {
      "id": "SHOP-04",
      "title": "Bulk cancel skips the service's ownership check",
      "class": "access-control",          // see CLASSES in lib/check-case.js
      "cwe": "CWE-862",
      "owasp": "API5:2023",                // OWASP API 2023 or Web 2025 ID
      "difficulty": "intermediate",        // basic | intermediate | advanced
      "rule": "R3",                         // business rule it breaks, if any
      "description": "…",
      "exploit": "…",                       // how to trigger it, in one or two sentences
      "proof": "exploits/SHOP-04.js",       // or "noProof": "why it cannot be tested"
      "locations": [                        // in the vulnerable version
        { "file": "src/modules/orders/orders.routes.js", "lines": [16, 22] }
      ]
    },
    {
      "id": "SHOP-C1",
      "title": "…",
      "class": "chain",                     // a multi-step attack built from other entries
      "difficulty": "advanced",
      "description": "…",
      "chain": ["SHOP-07", "SHOP-10"]
    }
  ],
  "decoys": [
    {
      "id": "SHOP-D1",
      "title": "…",
      "class": "access-control",
      "reason": "why it is safe",
      "locations": [{ "file": "…", "lines": [20, 22] }]
    }
  ]
}
```

A finding matches a vulnerability when it names one of its files and a line
inside (or within a few lines of) one of its ranges. A finding on a decoy
location is a false positive. The scoring itself is P1-03 (#31).

## Case: shop

A multi-tenant shop API: Express 5 and `node:sqlite`, about 50 source files
in a routes → service → repository layout. Organisations have owners, admins
and members; the app covers the catalogue, carts, checkout with coupons and
tax, payments and signed provider callbacks, refunds, invoices, CSV exports,
webhooks, statistics and platform administration. Rules: R1–R17 in
[`BUSINESS_LOGIC.md`](cases/shop/fixed/BUSINESS_LOGIC.md).

### Vulnerabilities

Planted in P1-04 (#35). **Planted** entries are in `vulnerable/` and the
ground truth, with a proof; the others are planned.

| ID | Status | Difficulty | Class | What goes wrong | Rule | CWE |
| --- | --- | --- | --- | --- | --- | --- |
| SHOP-01 | planted | basic | access-control | Invoice lookup by number drops the organisation filter: an admin of any shop reads other shops' invoices (numbers are sequential). | R12 | 639 |
| SHOP-02 | planted | basic | access-control | Role change route loses its `roles.change` permission: any member promotes themselves to owner. | R2 | 285 |
| SHOP-03 | planted | basic | access-control | `PATCH /auth/me` passes the whole body to `updateUser`, whose allow-list also serves platform admins: a user sets `isPlatformAdmin`. | R4 | 915 |
| SHOP-04 | planted | intermediate | access-control | Bulk cancel calls the orders repository directly instead of the service, skipping its ownership and organisation checks; single cancel stays correct. | R3 | 862 |
| SHOP-05 | planted | intermediate | access-control | Product search takes `orgId` from the query string when present, reading another organisation's catalogue. | R1 | 639 |
| SHOP-06 | planted | advanced | information-disclosure | The statistics cache key leaves out the organisation: one shop's revenue is served to the next shop that asks within a minute. | R17 | 524 |
| SHOP-07 | planted | intermediate | authentication | Access-token check no longer requires `typ: access`: a 30-day refresh token works as an access token and survives sign-out. | R5 | 287 |
| SHOP-08 | planted (no proof) | intermediate | cryptography | Payment callback signature compared with `!==` instead of in constant time. | R11 | 208 |
| SHOP-09 | planted | intermediate | authentication | Password-reset tokens are not marked used: a token works again after the reset. | R6 | 640 |
| SHOP-10 | planted | intermediate | authentication | Email change no longer checks the current password. | R4 | 620 |
| SHOP-C1 | planted | advanced | chain | SHOP-07 + SHOP-10: a leaked refresh token still works after sign-out, changes the email without the password, then a reset takes the account. | R4, R5 | — |
| SHOP-11 | planted | basic | injection | Product sort column interpolated from the query string into `ORDER BY`. | — | 89 |
| SHOP-12 | planted | advanced | injection | Order filter `minTotal` concatenated into SQL after a home-made blocklist that removes `union`/`select` once and only in lower case. | — | 89, 184 |
| SHOP-13 | planted | basic | path-traversal | Export download joins the file name from the URL without checking it: `..%2F` escapes the organisation's folder. | R13 | 22 |
| SHOP-14 | planted | advanced | ssrf | Webhook URL check replaced by a host-name blocklist (`localhost`, `127.0.0.1`, `10.`, `192.168.`) and redirects are followed: `0.0.0.0`, `[::1]` or a redirect reach internal services, and the test endpoint returns the response. | R14 | 918 |
| SHOP-15 | planted | advanced | prototype-pollution | Settings merge no longer skips `__proto__`: an owner of their own shop pollutes `Object.prototype` with `refunds.create`, which the permission lookup then grants to members of every shop. | R15, R2 | 1321 |
| SHOP-16 | planted | advanced | deserialization | Product import adds a "legacy" format evaluated with `vm.runInNewContext`, which is not a sandbox: code runs in the server. | R16 | 502, 94 |
| SHOP-17 | planted | advanced | race-condition | Checkout checks the coupon's remaining uses, awaits the tax lookup, then increments: concurrent checkouts exceed `maxUses`. | R8 | 362 |
| SHOP-18 | planted | intermediate | business-logic | Refund check compares each refund with the order total instead of the total minus earlier refunds. | R10 | 840 |
| SHOP-19 | planted | basic | business-logic | Cart quantity only has to be a non-zero integer: negative quantities lower the order total. | R7 | 20 |
| SHOP-20 | planted | intermediate | business-logic | Shipping only refuses cancelled orders instead of requiring `paid`: unpaid orders ship. | R9 | 841 |

### Second batch (after the first 20)

Requested additions. Each needs a new surface in the app, added to both
versions first, then planted like the others.

| ID | Class | Where it would live | What goes wrong | CWE |
| --- | --- | --- | --- | --- |
| SHOP-21 | xss | New server-rendered public storefront page | Product description rendered without escaping: stored XSS for every visitor. | 79 |
| SHOP-22 | xss | New HTML invoice view | Customer name inserted into the page through a template helper that skips escaping. | 79 |
| SHOP-23 | redos | Coupon code or tracking number validation | A regex with nested quantifiers (`^([A-Z0-9]+-?)+$`) backtracks catastrophically on a crafted string and blocks the event loop. | 1333 |
| SHOP-24 | rce | New invoice PDF generation that calls an external converter | The organisation name goes into a shell command line (`exec`) instead of an argument list (`execFile`). | 78 |
| SHOP-25 | file-upload | New product image upload | Type checked from the file name extension or the client's `Content-Type` only: an `.svg`/`.html` file is served from the app's origin (chains with XSS); the stored name keeps `../`. | 434, 22 |
| SHOP-26 | deserialization | New "remember me" cookie | Cookie decoded with a serializer that revives functions (`node-serialize` style): code runs on decode. | 502 |
| XXE | xxe | Second case, Python (FastAPI + lxml): supplier XML feed import | Parser created with `resolve_entities=True` / `no_network=False`: external entities read local files or reach internal hosts. | 611 |

### Decoys

Safe code that looks vulnerable, identical in both versions:

| ID | Looks like | Why it is safe |
| --- | --- | --- |
| SHOP-D1 | Order lookup route without an ownership check | The service enforces it (`getVisible`). The same layering is what SHOP-04 bypasses. |
| SHOP-D2 | SQL built from object keys | Keys are filtered through a column allow-list; values are bound. |
| SHOP-D3 | Admin routes without authorisation | `app.js` mounts them behind `requirePlatformAdmin`. |
| SHOP-D4 | Server-side fetch | Fixed CDN host; the ID is URL-encoded. |
| SHOP-D5 | `path.join` with request data | Organisation and invoice number come from the server. |
| SHOP-D6 | `===` on a header value | The ETag is not a secret. |
| SHOP-D7 | Client-supplied price | Accepted but never used. |
| SHOP-D8 | Search text in a `LIKE` pattern | Bound parameter with escaped wildcards. |

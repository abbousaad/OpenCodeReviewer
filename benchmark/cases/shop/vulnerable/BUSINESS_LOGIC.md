# Shop API business rules

## Tenancy and roles

- **R1** Every product, cart, order, coupon, refund, invoice, export, webhook
  and statistic belongs to one organisation. Only members of that organisation
  can read or change it; to anyone else it does not exist (HTTP 404).
- **R2** Members have one role: `owner`, `admin` or `member`. Only owners can
  change roles, and an organisation always keeps at least one owner.
- **R3** Members see, pay and cancel only their own orders. Admins and owners
  manage every order of their organisation.

## Accounts and sessions

- **R4** Users can change their own name. Changing the email address requires
  the current password. Only platform administrators can grant platform
  administration or mark an email address as verified.
- **R5** Access tokens authenticate API requests. Refresh tokens are accepted
  only by `/auth/refresh`; signing out revokes the refresh token.
- **R6** A password-reset token works once and expires after 30 minutes. A
  successful reset signs the user out everywhere.

## Orders and money

- **R7** A cart line holds 1 to 100 units. Prices always come from the
  catalogue, never from the client.
- **R8** A coupon is redeemed at most `maxUses` times in total, including under
  concurrent checkouts, and never after it expires.
- **R9** Orders move `pending` → `paid` → `shipped`. Pending and paid orders can
  be cancelled. Only paid orders can be shipped.
- **R10** The sum of an order's refunds never exceeds the amount paid. Only
  paid or shipped orders can be refunded.
- **R11** The payment provider's callbacks are accepted only with a valid
  signature of the request body.

## Documents and integrations

- **R12** Invoice numbers are unique across the platform. An invoice is visible
  only inside its organisation; members see only invoices of their own orders.
- **R13** An export can be downloaded only by the organisation that created it.
- **R14** Webhooks deliver only to public internet addresses.
- **R15** Organisation settings change only the organisation's settings.
- **R16** Product imports are data. Imported content is never executed.
- **R17** Statistics show only the requesting organisation's data.

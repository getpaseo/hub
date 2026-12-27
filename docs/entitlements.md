# Entitlements and billing

What an organization may do, and how hosted Stripe billing sets it.

## Invariants

- **Core enforces. Billing only stamps templates.** `src/billing/` depends on entitlements, never the reverse. Deleting it must leave a working app.
- **Self-hosted starts unlimited.** Without Stripe configuration there is no billing surface.
- **`granted` and `overrides` never overwrite each other.** A custom deal or hand-granted trial is a plan plus operator overrides, never a new plan.
- **Enforcement fails closed.** `EntitlementsService` is never an optional dependency. An optional one once skipped the seat check silently.
- **A new stored field gets a default in `normalizeStoredEntitlements`,** not a backfill migration.
- **A downgrade deletes nothing.** It only blocks growth.
- **Usage, operator, and billing are separate surfaces with separate gates.** Members read limits on Usage, hosted or not. Only an instance operator writes overrides. Billing never edits limits.
- **A locked control is a live link to the remedy,** not a disabled button. A disabled button explains nothing.

## Stripe

- Stripe owns prices and subscription state. Entitlement values are flat product metadata, so editing them in the dashboard re-stamps every organization on that plan.
- The subscription webhook re-reads live state instead of applying the event, so a late delivery cannot revert a newer one.
- No trials in the product. A canceled organization returns to Free, not to zero.
- Do not add `@better-auth/stripe`. Testing checkout through it means mocking the whole Stripe SDK. Version compatibility was not the problem.
- Tests use fixtures and no Stripe network. The fixture catalog must match the live products.

## Grant operator access

The bootstrap owner is the first operator. Grant any other operator with SQL:

```sql
update "user" set is_instance_operator = true where lower(email) = lower('someone@example.com');
```

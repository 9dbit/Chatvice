# Chatvice brand SEO and reviewed content engine

Reconstructed on 4 December 2026 from production e5d65d6 and the eight recovered blobs in PR #49. This is new source; historical tests of the lost candidate are not evidence for this revision.

Chatvice is the primary brand. Category queries provide acquisition paths for online stores, ecommerce, company profiles and customer service. The admin Strategy tab maps nine groups to existing pages; eight editorial opportunities include four Chatvice tutorials. Search volume is not asserted. Existing unrelated URLs remain available; the new queue does not expand them.

## Operations

Admin → SEO Content Engine: add an opportunity, generate a draft with a configured model, inspect the source facts and AI audit, edit, attest review, approve the current revision and schedule in WIB. Editing invalidates approval. Published articles can be revised without replacing the live content until the next approved publication. Refresh keeps the original URL.

The PostgreSQL seo_v2_* tables persist items, jobs, revisions, publication ledger and budget. Transactions and advisory locks coordinate separate workers. Leases expire after ten minutes; stale completions are rejected, retries are limited to three and unknown usage remains reserved. Defaults: one automatic draft daily after 08:00 WIB, two approved publications daily, 40,000 tokens/day. Text generation and audit use the selected existing provider profile without changing the merchant's active model. Sources are supplied facts, not autonomously fetched evidence. Editor attestation is mandatory; the AI audit is not proof of factual accuracy.

Run `node dist/seo-migrate.cjs` before web traffic during deployment. It adds the engine tables and blog_posts.updated_at without dropping existing data. Use `node dist/seo-worker.cjs` for the dedicated worker, health path /health, and set SEO_WORKER_ENABLED=false on the web service. Worker requires the same DATABASE_URL, SESSION_SECRET and configured provider references. The code also supports an embedded worker. Preserve existing payment pre-deploy checks. Do not apply the previous incomplete staged worker until this complete candidate passes acceptance.

Public pages render React HTML on the server. Each has a canonical title/description, missing pages return 404, utility pages are noindex and comparison articles use their /blog URL. Sitemap dates no longer change merely because a request was made. Sitemap cache expires within ten minutes; worker publication does not synchronously invalidate another process's cache.

## Measurement and limits

Brand, brand-plus-need and category search metrics are grouped separately from actual imported GSC query rows over 28 complete WIB days. GSC OAuth, URL inspection, automated image generation, currency-based provider costs, GA4 and verified paid attribution are not integrated. Browser events count page visits, demo views, registration clicks and reported signup success; they are not unique users or verified conversions. No message contents, email, visitor identifier or IP are stored by the SEO event table. Ranking and indexing outcomes remain unverified.

## Fresh acceptance

- `node --import tsx --test server/__tests__/seo-rebuild.node.test.ts`
- Set SEO_TEST_DATABASE_URL to a disposable localhost database ending _test, then run seo-postgres.node.test.ts for two-pool concurrency.
- `node --test server/__tests__/legacy-payment-routes.node.test.mjs`
- `npm run build`
- `node --import tsx script/verify-public-seo.ts`
- `npx playwright install chromium` then `node --import tsx script/verify-seo-browser.ts` (optional CHROMIUM_PATH).

The browser suite uses actual public pages and the actual admin component with synthetic APIs. It does not prove live login or provider billing. Full repository TypeScript has existing errors; compare the production baseline and fix newly introduced diagnostics.

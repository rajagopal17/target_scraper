# Synthetic fixtures

Hand-written pages that mimic the *shape* of the Phase 1 sites (ADB CMS tabular listing with pagination,
UN Women list of calls linking to PDFs/detail pages). They are **not** recordings of the real sites; they keep the
offline suite deterministic and zero-token.

Real recordings are produced by discovery / `npm run record -- --site <id>` into `test/fixtures/<site_id>/`
(listing_p1.html, detail_N.html) and `test/fixtures/llm/<prompt_hash>.json`; commit them after approval (F20 step 5).

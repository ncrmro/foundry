-- 50_website_audit.sql: DuckDB httpfs macros for querying uncompressed
-- USC-0028 website evidence audit ATIF-v1.8 artifacts directly from RustFS
-- or local example fixtures (`examples/atif/website-audit.atif.json`).

-- Run-level website audit summary (1 row per ATIF-v1.8 audit run)
CREATE OR REPLACE MACRO website_audit_runs(atif_glob) AS TABLE (
  SELECT
    session_id,
    TRY_CAST(extra->'$.website_audit'->>'$.audited_at' AS TIMESTAMPTZ)                        AS audited_at,
    COALESCE(extra->'$.foundry'->>'$.repo', 'unknown')                                        AS repo,
    extra->'$.website_audit'->>'$.target_type'                                                AS target_type,
    extra->'$.website_audit'->>'$.target_url'                                                 AS target_url,
    extra->'$.website_audit'->>'$.release_id'                                                 AS release_id,
    TRY_CAST(extra->'$.foundry'->>'$.pr_number' AS BIGINT)                                    AS pr_number,
    TRY_CAST(extra->>'$.passed' AS BOOLEAN)                                                   AS passed,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.endpoints'->'$.sitemap_xml'->>'$.url_count' AS BIGINT), 0) AS sitemap_urls,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.endpoints'->'$.sitemap_xml'->>'$.lastmod_coverage_pct' AS DOUBLE), 0.0) AS lastmod_coverage_pct,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.endpoints'->'$.robots_txt'->>'$.ok' AS BOOLEAN), FALSE) AS has_robots_txt,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.endpoints'->'$.rss_xml'->>'$.ok' AS BOOLEAN), FALSE)    AS has_rss_xml,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.endpoints'->'$.llms_txt'->>'$.ok' AS BOOLEAN), FALSE)   AS has_llms_txt,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.endpoints'->'$.index_json'->>'$.ok' AS BOOLEAN), FALSE) AS has_index_json,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.page_summary'->>'$.crawled_pages' AS BIGINT), 0)        AS crawled_pages,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.page_summary'->>'$.broken_pages' AS BIGINT), 0)         AS broken_pages,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.playwright'->>'$.console_error_count' AS BIGINT), 0)    AS console_errors,
    COALESCE(TRY_CAST(extra->'$.website_audit'->'$.playwright'->>'$.page_error_count' AS BIGINT), 0)       AS page_errors,
    TRY_CAST(extra->'$.website_audit'->'$.playwright'->'$.har'->>'$.request_count' AS BIGINT)              AS har_requests,
    TRY_CAST(extra->'$.website_audit'->'$.playwright'->'$.har'->>'$.transfer_bytes' AS BIGINT)             AS har_transfer_bytes,
    TRY_CAST(extra->'$.website_audit'->'$.lighthouse'->>'$.performance' AS BIGINT)                         AS lh_performance,
    TRY_CAST(extra->'$.website_audit'->'$.lighthouse'->>'$.accessibility' AS BIGINT)                       AS lh_accessibility,
    TRY_CAST(extra->'$.website_audit'->'$.lighthouse'->>'$.best_practices' AS BIGINT)                      AS lh_best_practices,
    TRY_CAST(extra->'$.website_audit'->'$.lighthouse'->>'$.seo' AS BIGINT)                                 AS lh_seo
  FROM read_json(
    atif_glob,
    format = 'auto',
    columns = {
      session_id: 'VARCHAR',
      extra: 'JSON'
    }
  )
  WHERE (extra->'$.website_audit') IS NOT NULL
  ORDER BY audited_at DESC NULLS LAST, session_id
);

-- Page-level crawl grain unnested directly from ATIF-v1.8 `extra.website_audit.pages`
CREATE OR REPLACE MACRO website_audit_pages(atif_glob) AS TABLE (
  WITH raw AS (
    SELECT
      session_id,
      TRY_CAST(extra->'$.website_audit'->>'$.audited_at' AS TIMESTAMPTZ) AS audited_at,
      COALESCE(extra->'$.foundry'->>'$.repo', 'unknown')                 AS repo,
      extra->'$.website_audit'->>'$.release_id'                          AS release_id,
      UNNEST(CAST(extra->'$.website_audit'->'$.pages' AS JSON[]))        AS page
    FROM read_json(
      atif_glob,
      format = 'auto',
      columns = {
        session_id: 'VARCHAR',
        extra: 'JSON'
      }
    )
    WHERE (extra->'$.website_audit') IS NOT NULL
      AND json_type(extra->'$.website_audit'->'$.pages') = 'ARRAY'
  )
  SELECT
    session_id,
    audited_at,
    repo,
    release_id,
    page->>'$.path'                                        AS page_path,
    page->>'$.url'                                         AS url,
    TRY_CAST(page->>'$.http_status' AS BIGINT)             AS http_status,
    TRY_CAST(page->>'$.redirect_count' AS BIGINT)          AS redirect_count,
    TRY_CAST(page->>'$.ttfb_ms' AS BIGINT)                 AS ttfb_ms,
    TRY_CAST(page->>'$.robots_allowed' AS BOOLEAN)         AS robots_allowed,
    TRY_CAST(page->>'$.noindex' AS BOOLEAN)                AS noindex,
    TRY_CAST(page->>'$.canonical_matches_self' AS BOOLEAN) AS canonical_matches_self,
    TRY_CAST(page->>'$.has_og' AS BOOLEAN)                 AS has_og,
    TRY_CAST(page->>'$.has_json_ld' AS BOOLEAN)            AS has_json_ld,
    TRY_CAST(page->>'$.in_sitemap' AS BOOLEAN)             AS in_sitemap,
    TRY_CAST(page->>'$.sitemap_valid_lastmod' AS BOOLEAN)  AS sitemap_valid_lastmod,
    TRY_CAST(page->>'$.in_rss' AS BOOLEAN)                 AS in_rss,
    TRY_CAST(page->>'$.in_llms_txt' AS BOOLEAN)            AS in_llms_txt,
    TRY_CAST(page->>'$.in_index_json' AS BOOLEAN)          AS in_index_json
  FROM raw
);

-- Private, append-only snapshots. Stable source IDs collapse overlapping extracts.
-- Supply a repo-scoped JSONL path or glob. Export times are UTC.
CREATE OR REPLACE MACRO factory_events(files) AS TABLE (
  SELECT * EXCLUDE(filename)
  FROM read_json(files, format='newline_delimited', filename=true, columns={
    kind:'VARCHAR', id:'VARCHAR', repo:'VARCHAR', number:'BIGINT', 'at':'TIMESTAMPTZ',
    actor:'VARCHAR', sha:'VARCHAR', state:'VARCHAR', workflow:'VARCHAR', captured:'TIMESTAMPTZ'
  })
  WHERE id IS NOT NULL AND repo IS NOT NULL AND "at" IS NOT NULL
  QUALIFY row_number() OVER (PARTITION BY repo, kind, id ORDER BY captured DESC NULLS LAST, filename DESC) = 1
);

-- First verdict latency is measured from PR creation, not from each push.
-- Historical workload counts include superseded verdicts; never use them to authorize a merge.
CREATE OR REPLACE MACRO factory_cutover(files, window_start, cutover, window_end, author_login, reviewer_login) AS TABLE (
  WITH events AS (SELECT * FROM factory_events(files)),
  enriched AS (
    SELECT e.*, p."at" AS opened,
      row_number() OVER (PARTITION BY e.repo,e.kind,e.number ORDER BY e."at",e.id) AS sequence_no
    FROM events e LEFT JOIN events p ON p.kind='pr' AND p.repo=e.repo AND p.number=e.number
  )
  SELECT repo, CASE WHEN "at" < cutover THEN 'before' ELSE 'after' END AS period,
    count(*) FILTER (kind='action') AS actions,
    count(*) FILTER (kind='action' AND state='failure') AS failed_actions,
    count(*) FILTER (kind='review') AS verdicts,
    avg((lower(actor)=lower(reviewer_login))::INTEGER) FILTER (kind='review') AS factory_review_share,
    avg((lower(actor)=lower(author_login))::INTEGER) FILTER (kind='pr') AS factory_author_share,
    median(epoch("at"-opened)) FILTER (kind='review' AND sequence_no=1 AND opened>=window_start AND "at">=opened) AS first_verdict_s,
    avg((state='recovered')::INTEGER) FILTER (kind='recovery' AND state IN ('recovered','exhausted','escalated')) AS recovery_rate
  FROM enriched WHERE "at">=window_start AND "at"<window_end GROUP BY 1,2
);

-- Summaries must be unique by session before aggregation. Never impute missing provider usage.
CREATE OR REPLACE MACRO factory_cache(files) AS TABLE (
  SELECT mode, sum(total_cached_tokens)::DOUBLE / nullif(sum(total_prompt_tokens),0) AS cache_ratio,
         count(*) AS summaries
  FROM read_json(files, columns={schema_version:'VARCHAR',mode:'VARCHAR',total_cached_tokens:'BIGINT',total_prompt_tokens:'BIGINT'})
  WHERE schema_version='ai-gateway-recorder-summary-v1' AND total_cached_tokens BETWEEN 0 AND total_prompt_tokens
  GROUP BY mode
);

-- One immutable branch reservation per issue. Use a private checkout or private archive.
CREATE OR REPLACE MACRO factory_preflight(receipt_glob, repo_key) AS TABLE (
  SELECT repo_key AS repo, issue, branch, base, "type"
  FROM read_json(receipt_glob, columns={issue:'BIGINT',branch:'VARCHAR',base:'VARCHAR','type':'VARCHAR'})
  WHERE issue>0 AND branch IS NOT NULL AND base IS NOT NULL
  GROUP BY ALL
);

-- Keep reviewer breakdown at its own grain. NULL actor is a visible unknown bucket.
CREATE OR REPLACE MACRO factory_reviewers(files, window_start, window_end) AS TABLE (
  SELECT repo, lower(actor) AS reviewer, count(*) AS verdicts
  FROM factory_events(files)
  WHERE kind='review' AND "at">=window_start AND "at"<window_end GROUP BY ALL
);

-- FR-026 squash-default repository merge policy snapshot.
-- Atomic grain: one row per (date_utc, repo), deduplicated to latest UTC capture per day.
-- Conformed dimensions: dim_date (date_utc), dim_org (org), dim_repo (repo).
CREATE OR REPLACE MACRO factory_squash_policy(files) AS TABLE (
  SELECT
    CAST(date_trunc('day', captured AT TIME ZONE 'UTC') AS DATE) AS date_utc,
    coalesce(org, split_part(repo, '/', 1)) AS org,
    repo,
    coalesce(enrolled, false) AS enrolled,
    coalesce(profile, 'unenrolled') AS profile,
    default_merge_style,
    coalesce(allow_squash_merge, false) AS allow_squash_merge,
    coalesce(allow_merge_commits, true) AS allow_merge_commits,
    coalesce(allow_fast_forward_only_merge, false) AS allow_fast_forward_only_merge,
    coalesce(default_delete_branch_after_merge, false) AS default_delete_branch_after_merge,
    (coalesce(allow_squash_merge, false)
      AND default_merge_style = 'squash'
      AND NOT coalesce(allow_merge_commits, true)) AS squash_compliant,
    (coalesce(allow_squash_merge, false)
      AND default_merge_style = 'squash'
      AND NOT coalesce(allow_merge_commits, true)
      AND coalesce(allow_fast_forward_only_merge, false)) AS milestone_ff_ready,
    captured
  FROM read_json(files, format='newline_delimited', filename=true, columns={
    org:'VARCHAR', repo:'VARCHAR', enrolled:'BOOLEAN', profile:'VARCHAR',
    default_merge_style:'VARCHAR', allow_squash_merge:'BOOLEAN', allow_merge_commits:'BOOLEAN',
    allow_fast_forward_only_merge:'BOOLEAN', default_delete_branch_after_merge:'BOOLEAN',
    captured:'TIMESTAMPTZ'
  })
  WHERE repo IS NOT NULL AND captured IS NOT NULL
  QUALIFY row_number() OVER (
    PARTITION BY repo, CAST(date_trunc('day', captured AT TIME ZONE 'UTC') AS DATE)
    ORDER BY captured DESC, filename DESC
  ) = 1
);

-- FR-026 linear main-branch commit history rate over UTC half-open [window_start, window_end).
-- Atomic input grain: one row per (repo, sha) deduplicated by latest capture.
CREATE OR REPLACE MACRO factory_linear_history(files, window_start, window_end) AS TABLE (
  WITH dedup AS (
    SELECT
      coalesce(org, split_part(repo, '/', 1)) AS org,
      repo,
      sha,
      parent_count,
      committed_at
    FROM read_json(files, format='newline_delimited', filename=true, columns={
      org:'VARCHAR', repo:'VARCHAR', sha:'VARCHAR', parent_count:'INTEGER',
      committed_at:'TIMESTAMPTZ', captured:'TIMESTAMPTZ'
    })
    WHERE repo IS NOT NULL AND sha IS NOT NULL AND committed_at IS NOT NULL AND parent_count IS NOT NULL
    QUALIFY row_number() OVER (PARTITION BY repo, sha ORDER BY captured DESC NULLS LAST, filename DESC) = 1
  )
  SELECT
    org,
    repo,
    count(*) AS sampled_commits,
    count(*) FILTER (WHERE parent_count > 1) AS merge_commits,
    count(*) FILTER (WHERE parent_count <= 1) AS linear_commits,
    1.0 - (count(*) FILTER (WHERE parent_count > 1))::DOUBLE / nullif(count(*), 0) AS linear_history_rate
  FROM dedup
  WHERE committed_at >= window_start AND committed_at < window_end
  GROUP BY org, repo
);

-- KS Foundry Product KPI rollup by (org, enrolled) combining policy compliance and linear history.
CREATE OR REPLACE MACRO factory_squash_summary(policy_files, commit_files, window_start, window_end) AS TABLE (
  WITH latest_policy AS (
    SELECT * FROM factory_squash_policy(policy_files)
    QUALIFY row_number() OVER (PARTITION BY repo ORDER BY date_utc DESC, captured DESC) = 1
  ),
  history AS (
    SELECT * FROM factory_linear_history(commit_files, window_start, window_end)
  )
  SELECT
    p.org,
    p.enrolled,
    count(*) AS repos_total,
    count(*) FILTER (WHERE p.squash_compliant) AS repos_squash_compliant,
    (count(*) FILTER (WHERE p.squash_compliant))::DOUBLE / nullif(count(*), 0) AS squash_policy_compliance_rate,
    count(*) FILTER (WHERE p.milestone_ff_ready) AS repos_milestone_ff_ready,
    CAST(coalesce(sum(h.sampled_commits), 0) AS BIGINT) AS sampled_commits,
    CAST(coalesce(sum(h.merge_commits), 0) AS BIGINT) AS merge_commits,
    1.0 - coalesce(sum(h.merge_commits), 0)::DOUBLE / nullif(sum(h.sampled_commits), 0) AS linear_history_rate
  FROM latest_policy p
  LEFT JOIN history h ON h.repo = p.repo
  GROUP BY p.org, p.enrolled
);

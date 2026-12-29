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

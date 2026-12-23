-- 00_init.sql: Configure DuckDB httpfs for Foundry's local/K8s RustFS S3 store.
-- Override credentials via DuckDB SET VARIABLE or env before reading if needed.
INSTALL httpfs;
LOAD httpfs;

CREATE OR REPLACE SECRET rustfs (
  TYPE S3,
  KEY_ID 'foundry',
  SECRET 'foundry-dev-secret',
  ENDPOINT '127.0.0.1:9000',
  URL_STYLE 'path',
  USE_SSL false
);

# Cron Batch Contract Validation Workflow

Added `.forgejo/workflows/cron-batch-validate.yaml` to provide a fast scheduled (`schedule`) and manually dispatchable (`workflow_dispatch`) `cron-*` batch workflow alongside `.forgejo/workflows/cron-update-images.yml`. Supports `priority_tier` (`cron-low`, `batch-deferrable`, `ci-batch`) and `runner` overrides for on-demand priority promotion on Kueue-backed Ocean runners.

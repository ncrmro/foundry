# Consolidate Forgejo workflows

Route resident assignment and approved-review automerge through agent.yaml. Keep the existing reusable agent cell interface. Run PR policy and persona reviews in Validate, and GitHub mirroring in Release. Preserve the fixed global image cron lock and the published reusable workflows. Refresh two EV-0250 fixture hashes for the already-merged editorial revision of USC-0025.

Merge after the prerequisite OpenBao and Kubernetes identity changes are active. https://git.ncrmro.com/ncrmro/ks-config/pulls/1065

Observability and product metrics are unaffected.

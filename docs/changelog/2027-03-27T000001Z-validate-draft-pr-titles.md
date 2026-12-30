# Validate conventional titles on Forgejo drafts

Strip Forgejo's draft title prefix before applying the Conventional
Commits check. The underlying title must pass the same validation on
draft and ready pull requests.

**Observability** — The result is reported by the
`PR Policy Gate / conventional-commits` Actions check.

**Product metrics** — N/A.

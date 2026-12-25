# Grounded map-reduce on ephemeral runners

Keep the current OIDC and ATIF handoff. Forward the configured DDGS MCP
endpoint to each search-enabled cell and call search_text. Reject missing
configuration, tool failures and unusable results to prevent an ungrounded
run being reported as successful. Validate the workflow copies, action tests,
image pins, SQL and ATIF fixtures independently of release automation.

# Keep optional website evidence available on runners without Chromium

USC-0028 records `playwright_browser_not_installed` when automatic capture
cannot launch the bundled browser because its executable is absent. Required
capture, explicit executable overrides, crashes and other launch failures still
fail the audit. No browser is downloaded during release.

The 125 Actions tests passed, including synthetic missing-browser, crash,
required-mode and explicit-path cases. Hosted releases have not been rerun.

## Observability

The existing website audit result carries the skip reason. No dashboard changes.

## Product metrics

N/A

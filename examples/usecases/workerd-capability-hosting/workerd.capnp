using Workerd = import "/workerd/workerd.capnp";

# Reference object-capability workerd configuration (USC-0007 §D / USC-0024).
#
# Pattern:
#   - `router`, `wiki-app`, and `preview-app` run with `globalOutbound = "no-egress"`
#     and receive ZERO raw S3 credentials.
#   - Only `s3-jail-wiki` and `s3-jail-preview` hold S3 SigV4 credentials and
#     private-only network access (`internal-s3`), each pinned to a fixed PREFIX.
#   - Deploy this config consolidated (`replicas: 2`) within a trust domain, or
#     split `workerd-prod` and `workerd-preview` into separate Deployments/namespaces
#     across organization boundaries (see topology-matrix.json).

const config :Workerd.Config = (
  services = [
    (name = "router", worker = .routerWorker),
    (name = "wiki-app", worker = .wikiAppWorker),
    (name = "preview-app", worker = .previewAppWorker),
    (name = "s3-jail-wiki", worker = .s3JailWiki),
    (name = "s3-jail-preview", worker = .s3JailPreview),
    (name = "internal-s3", network = (
      allow = ["private"],
      deny = ["public"],
    )),
    (name = "no-egress", network = (
      allow = [],
      deny = ["public", "private"],
    )),
  ],
  sockets = [
    (
      name = "http",
      address = "*:8080",
      http = (),
      service = "router",
    ),
  ],
);

const routerWorker :Workerd.Worker = (
  modules = [
    (name = "platform-router.mjs", esModule = embed "platform-router.mjs"),
  ],
  compatibilityDate = "2026-12-01",
  globalOutbound = "no-egress",
  bindings = [
    (name = "PROD_HOST", text = "wiki.example.com"),
    (name = "PREVIEW_DOMAIN", text = "preview.example.com"),
    (name = "WIKI_APP", service = "wiki-app"),
    (name = "PREVIEW_APP", service = "preview-app"),
  ],
);

const wikiAppWorker :Workerd.Worker = (
  modules = [
    (name = "app-worker.mjs", esModule = embed "app-worker.mjs"),
  ],
  compatibilityDate = "2026-12-01",
  globalOutbound = "no-egress",
  bindings = [
    (name = "ASSETS", service = "s3-jail-wiki"),
  ],
);

const previewAppWorker :Workerd.Worker = (
  modules = [
    (name = "preview-worker.mjs", esModule = embed "preview-worker.mjs"),
  ],
  compatibilityDate = "2026-12-01",
  globalOutbound = "no-egress",
  bindings = [
    (name = "PREVIEW_ASSETS", service = "s3-jail-preview"),
  ],
);

const s3JailWiki :Workerd.Worker = (
  modules = [
    (name = "s3-jail.mjs", esModule = embed "s3-jail.mjs"),
  ],
  compatibilityDate = "2026-12-01",
  globalOutbound = "internal-s3",
  bindings = [
    (name = "PREFIX", text = "prod/wiki"),
    (name = "S3_STATIC_BASE_URL", fromEnvironment = "S3_STATIC_BASE_URL"),
    (name = "S3_REGION", fromEnvironment = "S3_REGION"),
    (name = "S3_ACCESS_KEY_ID", fromEnvironment = "S3_ACCESS_KEY_ID"),
    (name = "S3_SECRET_ACCESS_KEY", fromEnvironment = "S3_SECRET_ACCESS_KEY"),
  ],
);

const s3JailPreview :Workerd.Worker = (
  modules = [
    (name = "s3-jail.mjs", esModule = embed "s3-jail.mjs"),
  ],
  compatibilityDate = "2026-12-01",
  globalOutbound = "internal-s3",
  bindings = [
    (name = "PREFIX", text = "preview"),
    (name = "S3_STATIC_BASE_URL", fromEnvironment = "S3_STATIC_BASE_URL"),
    (name = "S3_REGION", fromEnvironment = "S3_REGION"),
    (name = "S3_ACCESS_KEY_ID", fromEnvironment = "S3_ACCESS_KEY_ID"),
    (name = "S3_SECRET_ACCESS_KEY", fromEnvironment = "S3_SECRET_ACCESS_KEY"),
  ],
);

export function s3Request(opts: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  method?: string;
  pathname: string;
  query?: string;
  body?: Buffer | string;
  contentType?: string;
  contentEncoding?: string;
  region?: string;
}): Promise<Response>;

export function ensureBucket(opts: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  publicRead?: boolean;
  publicReadPrefix?: string;
}): Promise<void>;

export function presignS3Url(opts: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  key: string;
  method?: "GET" | "PUT" | "HEAD";
  expiresSeconds?: number;
  region?: string;
  now?: Date;
}): string;

export function resolvePagesPrefix(opts: {
  prefix?: string;
  owner?: string;
  repo?: string;
  kind?: "site" | "branch" | "pr" | "runs" | "artifact" | "tmp";
  ref?: string;
  pagesBasePrefix?: string;
}): string;

export function resolveStudioPlanPrefix(opts: {
  owner: string;
  repo: string;
  artifactId: string;
  studioBasePrefix?: string;
}): string;

export function resolveStudioCatalogKey(opts: {
  owner: string;
  repo: string;
  studioBasePrefix?: string;
}): string;

export function uploadDir(opts: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  prefix: string;
  localDir: string;
  compressText?: string;
}): Promise<{
  count: number;
  rawBytes: number;
  wireBytes: number;
  durationMs: number;
  compressText: string;
  url: string;
}>;

export function deletePrefix(opts: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  prefix: string;
}): Promise<{
  deleted: number;
  prefix: string;
}>;

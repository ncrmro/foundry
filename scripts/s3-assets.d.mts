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
}): Promise<void>;

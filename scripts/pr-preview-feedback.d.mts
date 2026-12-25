export const PREVIEW_COMMENT_MARKER: string;

export function buildStickyCommentBody(opts: {
  action?: "publish" | "delete";
  prNumber: number | string;
  previewUrl: string;
  commitSha?: string;
  screenshotUrls?: string[];
}): string;

export function postCommitStatus(opts: {
  apiBase: string;
  token: string;
  repoSlug: string;
  commitSha: string;
  kind?: string;
  previewUrl: string;
}): Promise<unknown>;

export function upsertStickyPreviewComment(opts: {
  apiBase: string;
  token: string;
  repoSlug: string;
  prNumber: number | string;
  action?: "publish" | "delete";
  previewUrl: string;
  commitSha?: string;
  screenshotUrls?: string[];
}): Promise<{ id: number; updated: boolean; body: string }>;

export function writePreviewAtif(opts: {
  outFile: string;
  mode: string;
  action: string;
  kind: string;
  refId: string;
  previewUrl: string;
}): Record<string, unknown>;

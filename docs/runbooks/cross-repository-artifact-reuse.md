# Reusing research object files across repositories

## Does Forgejo upload a duplicate Git LFS file twice?

In a 2026-12-28 test on Forgejo 17.0.1, **the second repository uploaded zero file bytes**. Two private repositories on one instance used the same authorized account, separate Git LFS 3.8.1 clients and independent caches. A rename changed the path but preserved the SHA-256 object ID (OID).

| Push | LFS payload sent | Observation |
| --- | ---: | --- |
| Original random file to A | 4,194,304 bytes | One payload PUT |
| Renamed copy to B | 0 bytes | Two metadata POSTs, no payload PUT |
| One byte changed in A | 4,194,304 bytes | New OID and a full payload PUT |

Git LFS transfers whole changed files. [Forgejo's batch handler](https://codeberg.org/forgejo/forgejo/src/tag/v17.0.1/services/lfs/server.go#L236-L255) checks access before reuse. A digest identifies content and grants no permission. This test says nothing about unrelated accounts or separate servers.

## Can a second repository still download the file after the first is deleted?

Yes, immediately after deleting A, a fresh clone of B fetched the original bytes into an empty LFS cache. Its SHA-256 matched the original. This checks immediate availability only. It does not establish retention after garbage collection, quota charges, replica counts or physical disk savings.

### Sanitized transfer record

The [measurement record](cross-repository-artifact-reuse.json) pairs the HTTP methods and final Git LFS progress lines with each fixture digest. The first two pointers matched. Only byte 4,194,304 changed in the control (0x05 to 0x04). The final row records B’s cold download and independently computed SHA-256 after A was removed. Random fixtures will produce different digests on repeat runs.

### Repeat the transfer and recovery checks

1. Create two disposable private repositories on a test instance. Use independent clones with separate LFS storage. Run `git lfs install --local` and `git lfs track '*.bin'` in each. Commit the attributes with the tracked files.
2. Generate a fresh fixture with `dd if=/dev/urandom of=original.bin bs=1048576 count=4`. Save its SHA-256 outside both clones. Copy the bytes into B under another tracked name. Check the staged pointers with `git show :original.bin` and the corresponding path in B.
3. Push A, then B. For each push set `GIT_LFS_PROGRESS` to a different absolute log path and enable `GIT_TRACE=1 GIT_CURL_VERBOSE=1` privately. Check payload PUTs and progress bytes separately from batch requests. Keep raw traces private because they can contain credentials or signed URLs.
4. Flip one byte in A, commit and push. Confirm the file size stays fixed and the OID changes.
5. Remove only the disposable A repository. Clone B with `GIT_LFS_SKIP_SMUDGE=1`, then run `git -c lfs.storage="$PWD/.git/isolated-lfs" lfs pull origin` inside that fresh clone. Compare the restored file with the saved digest before cleaning up B.

## How can RustFS reuse unchanged assets without uploading a whole ZIP?

In a separate local prototype, each repository wrote a manifest mapping paths to SHA-256 digests and sizes. Both manifests referenced **one payload key** in a shared, authorized scope. The second write sent only a 228-byte manifest. Changing one byte created a second payload key. Removing both manifests for A still allowed B to restore the original from an empty cache.

The writer explicitly checks for an existing content key and skips its upload. Equal bytes written under different S3 keys carry no such guarantee. This prototype does not provision a Foundry storage prefix or change Forgejo's managed LFS store.

For a research object, keep the paper, slide sources, figures and datasets as individually addressed files. Export a ZIP on demand. A small edit can change an entire archive's digest. In one local run, 118 files had 104 distinct digests. Initial sync sent 1,495,206,419 bytes including metadata, an unchanged sync sent zero, and a draft edit sent 1,571 bytes plus a 60,181-byte manifest. Counts exclude HTTP overhead.

Keep private manifests and payloads behind the [storage access boundary](../storage.md). Enforce authorization on reads and existence checks. Never put private evidence under public `pages/`. Before reclaiming shared bytes, check all retained versions and repositories in scope and allow a grace period for in-flight writes.

## Should the uploader compress assets before storing them?

Follow [Foundry’s storage policy](../storage.md#3-compression--delivery-path-evaluation-measured-data). Store individual files in their original formats with `ASSET_COMPRESS_TEXT=none`. DuckDB can then query raw HAR and ATIF JSON directly. Leave transparent compression at rest to ZFS and negotiate text compression on the wire through Envoy Gateway. Verify the route has a compression policy and check `Content-Encoding`. Skip recompression of formats such as PNG. A ZIP is an optional delivery export. Digest reuse works independently of compression and ZFS block deduplication.

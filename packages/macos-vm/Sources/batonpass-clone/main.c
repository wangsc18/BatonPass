/*
 * batonpass-clone — Zero-dependency macOS native APFS CoW & Turbo FS accelerator.
 *
 * Legacy CLI (100% backwards-compatible):
 *   batonpass-clone <src> <dst>
 *
 * Turbo subcommands (all binary-safe, NUL-delimited, skipping case-insensitive `.git`):
 *   batonpass-clone --scan <rootDir>
 *   batonpass-clone --hash-batch
 *   batonpass-clone --clone-batch [--skip-existing]
 *   batonpass-clone --diff <liveDir> <snapDir> [--strict-hash]
 *   batonpass-clone --cas-seal <liveDir> <objectsDir> <prevManifestOrDash> <newManifestOut> [--copy-fallback]
 *   batonpass-clone --diff-manifest <liveDir> <manifestPath> <objectsDir> [--strict-hash]
 *   batonpass-clone --diff-paths <liveDir> <manifestPath> <objectsDir> <relPath1> [<relPath2> ...]
 *   batonpass-clone --daemon
 *
 * Build: clang -O2 -Wall -Wextra -Werror -o batonpass-clone main.c
 */

#include <CommonCrypto/CommonDigest.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <sys/vnode.h>
#include <time.h>
#include <unistd.h>

#define MAX_SCAN_DEPTH 128
#define MAX_EXTENTS_CHECK 64
#define HASH_IO_BUF_SIZE (256U * 1024U)
#define BULK_ATTR_BUF_SIZE (64U * 1024U)
#define MAX_MANIFEST_BYTES (256U * 1024U * 1024U)
#define MAX_DAEMON_ARGC 1048576U
#define MAX_DAEMON_ARG_BYTES (64U * 1024U * 1024U)
#define STDIN_BUF_SIZE (64U * 1024U)
#define MANIFEST_CACHE_SLOTS 4
#define BULK_OBJ_INDEX_THRESHOLD 256U

/* ============================================================================
 * Growable Binary Output Buffer (`MemBuf`) & I/O Helpers
 * ============================================================================ */

typedef struct {
  uint8_t *data;
  size_t len;
  size_t cap;
  bool oom;
} MemBuf;

static void membuf_init(MemBuf *mb) {
  mb->data = NULL;
  mb->len = 0;
  mb->cap = 0;
  mb->oom = false;
}

static void membuf_free(MemBuf *mb) {
  free(mb->data);
  mb->data = NULL;
  mb->len = 0;
  mb->cap = 0;
  mb->oom = false;
}

static void membuf_reset(MemBuf *mb) {
  mb->len = 0;
  mb->oom = false;
}

static bool membuf_reserve(MemBuf *mb, size_t extra) {
  if (mb->oom) return false;
  if (extra > SIZE_MAX - mb->len) {
    mb->oom = true;
    return false;
  }
  size_t need = mb->len + extra;
  if (need <= mb->cap) return true;
  size_t new_cap = mb->cap ? mb->cap : 4096U;
  while (new_cap < need) {
    if (new_cap > SIZE_MAX / 2U) {
      new_cap = need;
      break;
    }
    new_cap *= 2U;
  }
  uint8_t *next = (uint8_t *)realloc(mb->data, new_cap);
  if (!next) {
    mb->oom = true;
    return false;
  }
  mb->data = next;
  mb->cap = new_cap;
  return true;
}

static bool membuf_append(MemBuf *mb, const void *src, size_t n) {
  if (n == 0) return !mb->oom;
  if (!membuf_reserve(mb, n)) return false;
  memcpy(mb->data + mb->len, src, n);
  mb->len += n;
  return true;
}

static bool membuf_append_byte(MemBuf *mb, uint8_t b) {
  if (!membuf_reserve(mb, 1)) return false;
  mb->data[mb->len++] = b;
  return true;
}

static bool membuf_append_cstr_nul(MemBuf *mb, const char *s) {
  return membuf_append(mb, s, strlen(s) + 1U);
}

static bool membuf_printf(MemBuf *mb, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static bool membuf_printf(MemBuf *mb, const char *fmt, ...) {
  if (mb->oom) return false;
  va_list ap1, ap2;
  va_start(ap1, fmt);
  va_copy(ap2, ap1);
  int needed = vsnprintf(NULL, 0, fmt, ap1);
  va_end(ap1);
  if (needed < 0) {
    va_end(ap2);
    mb->oom = true;
    return false;
  }
  size_t need_sz = (size_t)needed;
  if (!membuf_reserve(mb, need_sz + 1U)) {
    va_end(ap2);
    return false;
  }
  vsnprintf((char *)(mb->data + mb->len), need_sz + 1U, fmt, ap2);
  va_end(ap2);
  mb->len += need_sz;
  return true;
}

static bool write_all_fd(int fd, const uint8_t *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(fd, buf + off, len - off);
    if (w < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (w == 0) {
      errno = EIO;
      return false;
    }
    off += (size_t)w;
  }
  return true;
}

static void set_errf(MemBuf *err, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void set_errf(MemBuf *err, const char *fmt, ...) {
  if (!err) return;
  membuf_reset(err);
  va_list ap1, ap2;
  va_start(ap1, fmt);
  va_copy(ap2, ap1);
  int needed = vsnprintf(NULL, 0, fmt, ap1);
  va_end(ap1);
  if (needed < 0) {
    va_end(ap2);
    return;
  }
  if (membuf_reserve(err, (size_t)needed + 1U)) {
    vsnprintf((char *)err->data, (size_t)needed + 1U, fmt, ap2);
    err->len = (size_t)needed;
  }
  va_end(ap2);
}

static char *xstrdup_n(const char *s, size_t n) {
  char *p = (char *)malloc(n + 1U);
  if (!p) return NULL;
  if (n > 0) memcpy(p, s, n);
  p[n] = '\0';
  return p;
}

static char *join_path(const char *a, const char *b) {
  size_t la = strlen(a);
  size_t lb = strlen(b);
  while (la > 1 && a[la - 1] == '/') la--;
  bool need_sep = (la > 0 && a[la - 1] != '/');
  size_t total = la + (need_sep ? 1U : 0U) + lb;
  char *out = (char *)malloc(total + 1U);
  if (!out) return NULL;
  memcpy(out, a, la);
  size_t pos = la;
  if (need_sep) out[pos++] = '/';
  memcpy(out + pos, b, lb);
  out[pos + lb] = '\0';
  return out;
}

static char *join_rel(const char *prefix, const char *name) {
  if (!prefix || prefix[0] == '\0') {
    return xstrdup_n(name, strlen(name));
  }
  size_t lp = strlen(prefix);
  size_t ln = strlen(name);
  char *out = (char *)malloc(lp + 1U + ln + 1U);
  if (!out) return NULL;
  memcpy(out, prefix, lp);
  out[lp] = '/';
  memcpy(out + lp + 1U, name, ln);
  out[lp + 1U + ln] = '\0';
  return out;
}

/* ============================================================================
 * Validation, Racy-Window, Hashing & APFS Multi-Extent Physical Block Compare
 * ============================================================================ */

static bool is_valid_sha256_hex(const char *s) {
  if (!s) return false;
  for (size_t i = 0; i < 64; i++) {
    char c = s[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return s[64] == '\0';
}

static bool is_safe_rel_path(const char *rel) {
  if (!rel || rel[0] == '\0' || rel[0] == '/') return false;
  const char *p = rel;
  while (*p != '\0') {
    const char *slash = strchr(p, '/');
    size_t seg_len = slash ? (size_t)(slash - p) : strlen(p);
    if (seg_len == 0) return false;
    if (seg_len == 1 && p[0] == '.') return false;
    if (seg_len == 2 && p[0] == '.' && p[1] == '.') return false;
    if (seg_len == 4 && strncasecmp(p, ".git", 4) == 0) return false;
    if (!slash) break;
    p = slash + 1;
  }
  return true;
}

static bool is_non_racy(int64_t mtime_nsec,
                        int64_t ctime_sec,
                        int64_t ctime_nsec,
                        int64_t ref_sec,
                        int64_t ref_nsec) {
  if (mtime_nsec != 0 || ctime_nsec != 0) {
    int64_t thresh_sec = ref_sec;
    int64_t thresh_nsec = ref_nsec - 10000000LL; /* 10 ms safety guard */
    if (thresh_nsec < 0) {
      thresh_sec -= 1;
      thresh_nsec += 1000000000LL;
    }
    if (ctime_sec < thresh_sec) return true;
    if (ctime_sec > thresh_sec) return false;
    return ctime_nsec < thresh_nsec;
  }
  /* Coarse 1-second timestamp filesystem */
  return ctime_sec < (ref_sec - 1);
}

static void sha256_to_hex(const unsigned char digest[CC_SHA256_DIGEST_LENGTH], char out[65]) {
  static const char hex[] = "0123456789abcdef";
  for (size_t i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    out[i * 2] = hex[(digest[i] >> 4) & 0x0F];
    out[i * 2 + 1] = hex[digest[i] & 0x0F];
  }
  out[64] = '\0';
}

static int hash_fd_sha256(int fd, uint8_t *io_buf, size_t io_buf_sz,
                          char out_hex[65], int64_t *out_bytes) {
  CC_SHA256_CTX ctx;
  CC_SHA256_Init(&ctx);
  int64_t total = 0;
  for (;;) {
    ssize_t n = read(fd, io_buf, io_buf_sz);
    if (n < 0) {
      if (errno == EINTR) continue;
      return errno ? errno : EIO;
    }
    if (n == 0) break;
    CC_SHA256_Update(&ctx, io_buf, (CC_LONG)n);
    total += (int64_t)n;
  }
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(digest, &ctx);
  sha256_to_hex(digest, out_hex);
  if (out_bytes) *out_bytes = total;
  return 0;
}

static int hash_path_sha256(const char *path, uint8_t *io_buf, size_t io_buf_sz,
                            char out_hex[65], int64_t *out_bytes) {
  int fd;
  do {
    fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return errno ? errno : EIO;

  struct stat st;
  if (fstat(fd, &st) != 0) {
    int err = errno ? errno : EIO;
    close(fd);
    return err;
  }
  if (!S_ISREG(st.st_mode)) {
    close(fd);
    return S_ISDIR(st.st_mode) ? EISDIR : EINVAL;
  }

  int rc = hash_fd_sha256(fd, io_buf, io_buf_sz, out_hex, out_bytes);
  close(fd);
  return rc;
}

/*
 * Multi-extent APFS F_LOG2PHYS_EXT physical block identity check covering [0, size).
 * Returns:
 *   1 if BOTH regular files are proven to map to the exact same physical extents on the same device
 *     (zero data bytes read; mathematically guarantees byte-for-byte equality).
 *   0 if inconclusive, different extents, cross-device, compressed, sparse hole, >64 extents, or error
 *     (caller MUST fall back to CC_SHA256 to decide equality vs modification).
 */
static int same_physical_extents_fds(int fd_a, int fd_b, int64_t expected_size) {
  if (expected_size <= 0) return 0;

  struct stat sa, sb;
  if (fstat(fd_a, &sa) != 0 || fstat(fd_b, &sb) != 0) return 0;
  if (!S_ISREG(sa.st_mode) || !S_ISREG(sb.st_mode)) return 0;
  if (sa.st_dev != sb.st_dev) return 0;
  if ((int64_t)sa.st_size != expected_size || (int64_t)sb.st_size != expected_size) return 0;
#ifdef UF_COMPRESSED
  if ((sa.st_flags & UF_COMPRESSED) || (sb.st_flags & UF_COMPRESSED)) return 0;
#endif
  if (sa.st_ino == sb.st_ino) return 1;

  off_t off = 0;
  off_t total = (off_t)expected_size;
  for (int iter = 0; iter < MAX_EXTENTS_CHECK && off < total; iter++) {
    struct log2phys la, lb;
    memset(&la, 0, sizeof(la));
    memset(&lb, 0, sizeof(lb));
    la.l2p_devoffset = off;
    la.l2p_contigbytes = total - off;
    lb.l2p_devoffset = off;
    lb.l2p_contigbytes = total - off;

    if (fcntl(fd_a, F_LOG2PHYS_EXT, &la) != 0) return 0;
    if (fcntl(fd_b, F_LOG2PHYS_EXT, &lb) != 0) return 0;

    if (la.l2p_devoffset <= 0 || lb.l2p_devoffset <= 0) return 0;
    if (la.l2p_contigbytes <= 0 || lb.l2p_contigbytes <= 0) return 0;
    if (la.l2p_devoffset != lb.l2p_devoffset) return 0;

    off_t step = la.l2p_contigbytes < lb.l2p_contigbytes ? la.l2p_contigbytes : lb.l2p_contigbytes;
    if (step > total - off) step = total - off;
    if (step <= 0) return 0;
    off += step;
  }

  return (off == total) ? 1 : 0;
}

static bool files_equal_content(const char *path_a, const char *path_b,
                                int64_t expected_size, bool strict_hash,
                                uint8_t *io_buf, size_t io_buf_sz,
                                bool *out_equal, MemBuf *err) {
  int fd_a = -1;
  int fd_b = -1;
  do { fd_a = open(path_a, O_RDONLY | O_NOFOLLOW | O_CLOEXEC); } while (fd_a < 0 && errno == EINTR);
  if (fd_a < 0) {
    set_errf(err, "open failed for \"%s\": errno=%d (%s)", path_a, errno, strerror(errno));
    return false;
  }
  do { fd_b = open(path_b, O_RDONLY | O_NOFOLLOW | O_CLOEXEC); } while (fd_b < 0 && errno == EINTR);
  if (fd_b < 0) {
    int e = errno;
    close(fd_a);
    set_errf(err, "open failed for \"%s\": errno=%d (%s)", path_b, e, strerror(e));
    return false;
  }

  struct stat sa, sb;
  if (fstat(fd_a, &sa) != 0 || fstat(fd_b, &sb) != 0) {
    int e = errno;
    close(fd_a);
    close(fd_b);
    set_errf(err, "fstat failed comparing \"%s\" and \"%s\": errno=%d (%s)", path_a, path_b, e, strerror(e));
    return false;
  }
  if (!S_ISREG(sa.st_mode) || !S_ISREG(sb.st_mode)) {
    close(fd_a);
    close(fd_b);
    *out_equal = false;
    return true;
  }
  if (sa.st_size != sb.st_size) {
    close(fd_a);
    close(fd_b);
    *out_equal = false;
    return true;
  }
  if (sa.st_size == 0) {
    close(fd_a);
    close(fd_b);
    *out_equal = true;
    return true;
  }

  if (!strict_hash && same_physical_extents_fds(fd_a, fd_b, (int64_t)sa.st_size) == 1) {
    (void)expected_size;
    close(fd_a);
    close(fd_b);
    *out_equal = true;
    return true;
  }

  char ha[65], hb[65];
  int64_t na = 0, nb = 0;
  int rca = hash_fd_sha256(fd_a, io_buf, io_buf_sz, ha, &na);
  int rcb = (rca == 0) ? hash_fd_sha256(fd_b, io_buf, io_buf_sz, hb, &nb) : 0;
  close(fd_a);
  close(fd_b);
  if (rca != 0) {
    set_errf(err, "read/hash failed for \"%s\": errno=%d (%s)", path_a, rca, strerror(rca));
    return false;
  }
  if (rcb != 0) {
    set_errf(err, "read/hash failed for \"%s\": errno=%d (%s)", path_b, rcb, strerror(rcb));
    return false;
  }
  *out_equal = (na == nb && strcmp(ha, hb) == 0);
  return true;
}

/* ============================================================================
 * Recursive Directory Tree Scanner (`getattrlistbulk(2)`)
 * ============================================================================ */

typedef enum {
  ENTRY_FILE = 1,
  ENTRY_SYMLINK = 2,
} EntryKind;

typedef struct {
  EntryKind kind;
  int64_t dev;
  uint64_t ino;
  int64_t size;
  uint32_t mode;
  int64_t mtime_sec;
  int64_t mtime_nsec;
  int64_t ctime_sec;
  int64_t ctime_nsec;
  char *rel_path;
  char *link_target; /* Only for ENTRY_SYMLINK */
  char sha256[65];   /* Only used in ManifestEntry / CAS sealing */
} TreeEntry;

typedef struct {
  TreeEntry *items;
  size_t len;
  size_t cap;
  uint64_t file_count;
  uint64_t total_bytes;
  int64_t snap_start_sec;
  int64_t snap_start_nsec;
} TreeList;

static void treelist_init(TreeList *tl) {
  memset(tl, 0, sizeof(*tl));
}

static void treelist_free(TreeList *tl) {
  for (size_t i = 0; i < tl->len; i++) {
    free(tl->items[i].rel_path);
    free(tl->items[i].link_target);
  }
  free(tl->items);
  memset(tl, 0, sizeof(*tl));
}

static bool treelist_push(TreeList *tl, const TreeEntry *e) {
  if (tl->len == tl->cap) {
    size_t next_cap = tl->cap ? tl->cap * 2U : 128U;
    TreeEntry *next = (TreeEntry *)realloc(tl->items, next_cap * sizeof(TreeEntry));
    if (!next) return false;
    tl->items = next;
    tl->cap = next_cap;
  }
  tl->items[tl->len++] = *e;
  return true;
}

static int cmp_tree_entry(const void *a, const void *b) {
  const TreeEntry *ea = (const TreeEntry *)a;
  const TreeEntry *eb = (const TreeEntry *)b;
  return strcmp(ea->rel_path, eb->rel_path);
}

static void treelist_sort(TreeList *tl) {
  if (tl->len > 1) {
    qsort(tl->items, tl->len, sizeof(TreeEntry), cmp_tree_entry);
  }
}

static bool readlinkat_checked(int dirfd, const char *name, char **out_target, MemBuf *err) {
  size_t buf_sz = 4096U;
  for (;;) {
    char *buf = (char *)malloc(buf_sz);
    if (!buf) {
      set_errf(err, "out of memory allocating readlink buffer");
      return false;
    }
    ssize_t n = readlinkat(dirfd, name, buf, buf_sz);
    if (n < 0) {
      int e = errno;
      free(buf);
      set_errf(err, "readlinkat failed for \"%s\": errno=%d (%s)", name, e, strerror(e));
      return false;
    }
    if ((size_t)n < buf_sz) {
      buf[n] = '\0';
      *out_target = buf;
      return true;
    }
    free(buf);
    if (buf_sz >= 65536U) {
      set_errf(err, "readlinkat truncated for \"%s\" (>= %zu bytes)", name, buf_sz);
      return false;
    }
    buf_sz *= 2U;
  }
}

static bool scan_dir_fd(int dirfd, const char *rel_prefix, int depth,
                        TreeList *out, MemBuf *err) {
  if (depth > MAX_SCAN_DEPTH) {
    set_errf(err, "directory depth exceeded max %d at \"%s\"", MAX_SCAN_DEPTH, rel_prefix);
    return false;
  }

  /* 8-byte aligned heap buffer for getattrlistbulk(2) */
  uint64_t *raw_buf = (uint64_t *)malloc(BULK_ATTR_BUF_SIZE);
  if (!raw_buf) {
    set_errf(err, "out of memory allocating getattrlistbulk buffer");
    return false;
  }

  struct attrlist al;
  memset(&al, 0, sizeof(al));
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr =
      ATTR_CMN_RETURNED_ATTRS |
      ATTR_CMN_ERROR |
      ATTR_CMN_NAME |
      ATTR_CMN_DEVID |
      ATTR_CMN_OBJTYPE |
      ATTR_CMN_MODTIME |
      ATTR_CMN_CHGTIME |
      ATTR_CMN_ACCESSMASK |
      ATTR_CMN_FILEID;
  al.fileattr = ATTR_FILE_DATALENGTH;

  /* Collect subdirectory names while scanning this dir so we release raw_buf before recursing */
  char **subdirs = NULL;
  size_t subdirs_len = 0;
  size_t subdirs_cap = 0;
  bool ok = true;

  for (;;) {
    int count = getattrlistbulk(dirfd, &al, raw_buf, BULK_ATTR_BUF_SIZE, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      set_errf(err, "getattrlistbulk failed at \"%s\": errno=%d (%s)",
               rel_prefix[0] ? rel_prefix : ".", errno, strerror(errno));
      ok = false;
      break;
    }
    if (count == 0) break;

    const uint8_t *buf_start = (const uint8_t *)raw_buf;
    const uint8_t *buf_end = buf_start + BULK_ATTR_BUF_SIZE;
    const uint8_t *cursor = buf_start;

    for (int i = 0; i < count; i++) {
      if ((size_t)(buf_end - cursor) < sizeof(uint32_t)) {
        set_errf(err, "getattrlistbulk truncated entry length");
        ok = false;
        break;
      }
      uint32_t entry_len = 0;
      memcpy(&entry_len, cursor, sizeof(uint32_t));
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          (size_t)(buf_end - cursor) < entry_len) {
        set_errf(err, "getattrlistbulk invalid entry length %u", entry_len);
        ok = false;
        break;
      }

      const uint8_t *entry_end = cursor + entry_len;
      const uint8_t *p = cursor + sizeof(uint32_t);

      /* 1. ATTR_CMN_RETURNED_ATTRS (always first) */
      attribute_set_t ret;
      memcpy(&ret, p, sizeof(attribute_set_t));
      p += sizeof(attribute_set_t);

      /* 2. ATTR_CMN_ERROR (always right after RETURNED_ATTRS if returned) */
      if (ret.commonattr & ATTR_CMN_ERROR) {
        if ((size_t)(entry_end - p) < sizeof(uint32_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_ERROR");
          ok = false;
          break;
        }
        uint32_t entry_err = 0;
        memcpy(&entry_err, p, sizeof(uint32_t));
        p += sizeof(uint32_t);
        if (entry_err != 0) {
          set_errf(err, "getattrlistbulk entry error at \"%s\": errno=%u (%s)",
                   rel_prefix[0] ? rel_prefix : ".", entry_err, strerror((int)entry_err));
          ok = false;
          break;
        }
      }

      /* 3. ATTR_CMN_NAME (0x00000001) */
      const char *name = NULL;
      if (ret.commonattr & ATTR_CMN_NAME) {
        if ((size_t)(entry_end - p) < sizeof(attrreference_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_NAME");
          ok = false;
          break;
        }
        attrreference_t name_ref;
        memcpy(&name_ref, p, sizeof(attrreference_t));
        const uint8_t *ref_base = p;
        p += sizeof(attrreference_t);

        if (name_ref.attr_dataoffset < 0 || name_ref.attr_length == 0 ||
            (size_t)(entry_end - ref_base) < (size_t)name_ref.attr_dataoffset ||
            (size_t)(entry_end - (ref_base + name_ref.attr_dataoffset)) < (size_t)name_ref.attr_length) {
          set_errf(err, "getattrlistbulk invalid ATTR_CMN_NAME bounds");
          ok = false;
          break;
        }
        const char *name_ptr = (const char *)(ref_base + name_ref.attr_dataoffset);
        if (memchr(name_ptr, '\0', name_ref.attr_length) == NULL) {
          set_errf(err, "getattrlistbulk unterminated ATTR_CMN_NAME");
          ok = false;
          break;
        }
        name = name_ptr;
      }

      /* 4. ATTR_CMN_DEVID (0x00000002) */
      bool has_dev = false;
      dev_t dev_val = 0;
      if (ret.commonattr & ATTR_CMN_DEVID) {
        if ((size_t)(entry_end - p) < sizeof(dev_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_DEVID");
          ok = false;
          break;
        }
        memcpy(&dev_val, p, sizeof(dev_t));
        p += sizeof(dev_t);
        has_dev = true;
      }

      /* 5. ATTR_CMN_OBJTYPE (0x00000008) */
      bool has_objtype = false;
      fsobj_type_t objtype = VNON;
      if (ret.commonattr & ATTR_CMN_OBJTYPE) {
        if ((size_t)(entry_end - p) < sizeof(fsobj_type_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_OBJTYPE");
          ok = false;
          break;
        }
        memcpy(&objtype, p, sizeof(fsobj_type_t));
        p += sizeof(fsobj_type_t);
        has_objtype = true;
      }

      /* 6. ATTR_CMN_MODTIME (0x00000400) */
      bool has_mtime = false;
      struct timespec mtime_val = {0, 0};
      if (ret.commonattr & ATTR_CMN_MODTIME) {
        if ((size_t)(entry_end - p) < sizeof(struct timespec)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_MODTIME");
          ok = false;
          break;
        }
        memcpy(&mtime_val, p, sizeof(struct timespec));
        p += sizeof(struct timespec);
        has_mtime = true;
      }

      /* 7. ATTR_CMN_CHGTIME (0x00000800) */
      bool has_ctime = false;
      struct timespec ctime_val = {0, 0};
      if (ret.commonattr & ATTR_CMN_CHGTIME) {
        if ((size_t)(entry_end - p) < sizeof(struct timespec)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_CHGTIME");
          ok = false;
          break;
        }
        memcpy(&ctime_val, p, sizeof(struct timespec));
        p += sizeof(struct timespec);
        has_ctime = true;
      }

      /* 8. ATTR_CMN_ACCESSMASK (0x00020000) */
      bool has_mode = false;
      uint32_t accessmask = 0;
      if (ret.commonattr & ATTR_CMN_ACCESSMASK) {
        if ((size_t)(entry_end - p) < sizeof(uint32_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_ACCESSMASK");
          ok = false;
          break;
        }
        memcpy(&accessmask, p, sizeof(uint32_t));
        p += sizeof(uint32_t);
        has_mode = true;
      }

      /* 9. ATTR_CMN_FILEID (0x02000000) */
      bool has_ino = false;
      uint64_t fileid = 0;
      if (ret.commonattr & ATTR_CMN_FILEID) {
        if ((size_t)(entry_end - p) < sizeof(uint64_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_CMN_FILEID");
          ok = false;
          break;
        }
        memcpy(&fileid, p, sizeof(uint64_t));
        p += sizeof(uint64_t);
        has_ino = true;
      }

      /* 10. ATTR_FILE_DATALENGTH (fileattr 0x00000200) */
      bool has_size = false;
      off_t data_len = 0;
      if (ret.fileattr & ATTR_FILE_DATALENGTH) {
        if ((size_t)(entry_end - p) < sizeof(off_t)) {
          set_errf(err, "getattrlistbulk truncated ATTR_FILE_DATALENGTH");
          ok = false;
          break;
        }
        memcpy(&data_len, p, sizeof(off_t));
        p += sizeof(off_t);
        has_size = true;
      }

      cursor = entry_end;

      if (!name || name[0] == '\0' || !has_objtype) {
        set_errf(err, "getattrlistbulk missing required NAME or OBJTYPE");
        ok = false;
        break;
      }

      if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) {
        continue;
      }
      /* Skip `.git` case-insensitively at the C layer before descending */
      if (strcasecmp(name, ".git") == 0) {
        continue;
      }
      if (strchr(name, '/') != NULL) {
        set_errf(err, "invalid directory entry name containing '/'");
        ok = false;
        break;
      }

      if (objtype == VDIR) {
        char *copy = xstrdup_n(name, strlen(name));
        if (!copy) {
          set_errf(err, "out of memory recording subdirectory");
          ok = false;
          break;
        }
        if (subdirs_len == subdirs_cap) {
          size_t next_cap = subdirs_cap ? subdirs_cap * 2U : 16U;
          char **next = (char **)realloc(subdirs, next_cap * sizeof(char *));
          if (!next) {
            free(copy);
            set_errf(err, "out of memory growing subdirectory list");
            ok = false;
            break;
          }
          subdirs = next;
          subdirs_cap = next_cap;
        }
        subdirs[subdirs_len++] = copy;
      } else if (objtype == VREG) {
        if (!has_dev || !has_ino || !has_size || !has_mode || !has_mtime || !has_ctime) {
          struct stat st;
          if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            set_errf(err, "fstatat fallback failed for \"%s\": errno=%d (%s)",
                     name, errno, strerror(errno));
            ok = false;
            break;
          }
          dev_val = st.st_dev;
          fileid = (uint64_t)st.st_ino;
          data_len = st.st_size;
          accessmask = (uint32_t)st.st_mode;
          mtime_val = st.st_mtimespec;
          ctime_val = st.st_ctimespec;
        }
        char *rel = join_rel(rel_prefix, name);
        if (!rel) {
          set_errf(err, "out of memory building relative path");
          ok = false;
          break;
        }
        TreeEntry te;
        memset(&te, 0, sizeof(te));
        te.kind = ENTRY_FILE;
        te.dev = (int64_t)dev_val;
        te.ino = fileid;
        te.size = (int64_t)data_len;
        te.mode = accessmask & 07777U;
        te.mtime_sec = (int64_t)mtime_val.tv_sec;
        te.mtime_nsec = (int64_t)mtime_val.tv_nsec;
        te.ctime_sec = (int64_t)ctime_val.tv_sec;
        te.ctime_nsec = (int64_t)ctime_val.tv_nsec;
        te.rel_path = rel;
        if (!treelist_push(out, &te)) {
          free(rel);
          set_errf(err, "out of memory storing file entry");
          ok = false;
          break;
        }
        out->file_count += 1;
        if (data_len > 0) out->total_bytes += (uint64_t)data_len;
      } else if (objtype == VLNK) {
        if (!has_mode) {
          struct stat st;
          if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            set_errf(err, "fstatat fallback failed for symlink \"%s\": errno=%d (%s)",
                     name, errno, strerror(errno));
            ok = false;
            break;
          }
          accessmask = (uint32_t)st.st_mode;
        }
        char *target = NULL;
        if (!readlinkat_checked(dirfd, name, &target, err)) {
          ok = false;
          break;
        }
        char *rel = join_rel(rel_prefix, name);
        if (!rel) {
          free(target);
          set_errf(err, "out of memory building symlink relative path");
          ok = false;
          break;
        }
        TreeEntry te;
        memset(&te, 0, sizeof(te));
        te.kind = ENTRY_SYMLINK;
        te.mode = accessmask & 07777U;
        te.rel_path = rel;
        te.link_target = target;
        if (!treelist_push(out, &te)) {
          free(rel);
          free(target);
          set_errf(err, "out of memory storing symlink entry");
          ok = false;
          break;
        }
        out->file_count += 1;
      }
      /* Safely ignore special objects (FIFO, socket, block/char device) */
    }
    if (!ok) break;
  }

  free(raw_buf);

  for (size_t i = 0; i < subdirs_len && ok; i++) {
    int child_fd;
    do {
      child_fd = openat(dirfd, subdirs[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    } while (child_fd < 0 && errno == EINTR);
    if (child_fd < 0) {
      set_errf(err, "openat directory failed for \"%s/%s\": errno=%d (%s)",
               rel_prefix[0] ? rel_prefix : ".", subdirs[i], errno, strerror(errno));
      ok = false;
      break;
    }
    char *child_rel = join_rel(rel_prefix, subdirs[i]);
    if (!child_rel) {
      close(child_fd);
      set_errf(err, "out of memory building child prefix");
      ok = false;
      break;
    }
    ok = scan_dir_fd(child_fd, child_rel, depth + 1, out, err);
    close(child_fd);
    free(child_rel);
  }

  for (size_t i = 0; i < subdirs_len; i++) free(subdirs[i]);
  free(subdirs);
  return ok;
}

static bool scan_tree(const char *root_dir, TreeList *out, MemBuf *err) {
  treelist_init(out);
  struct timespec now_ts;
  if (clock_gettime(CLOCK_REALTIME, &now_ts) != 0) {
    set_errf(err, "clock_gettime failed: errno=%d (%s)", errno, strerror(errno));
    return false;
  }
  out->snap_start_sec = (int64_t)now_ts.tv_sec;
  out->snap_start_nsec = (int64_t)now_ts.tv_nsec;

  int root_fd;
  do {
    root_fd = open(root_dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  } while (root_fd < 0 && errno == EINTR);
  if (root_fd < 0) {
    set_errf(err, "open root directory \"%s\" failed: errno=%d (%s)",
             root_dir, errno, strerror(errno));
    return false;
  }

  bool ok = scan_dir_fd(root_fd, "", 0, out, err);
  close(root_fd);
  if (!ok) {
    treelist_free(out);
    return false;
  }
  treelist_sort(out);
  return true;
}

/* ============================================================================
 * V1 NUL-Delimited Manifest Parser & Atomic Writer
 * ============================================================================ */

static bool parse_i64_strict(const char *s, int64_t *out) {
  if (!s || s[0] == '\0') return false;
  char *end = NULL;
  errno = 0;
  long long v = strtoll(s, &end, 10);
  if (errno != 0 || !end || *end != '\0') return false;
  *out = (int64_t)v;
  return true;
}

static bool parse_u64_strict(const char *s, uint64_t *out) {
  if (!s || s[0] == '\0' || s[0] == '-') return false;
  char *end = NULL;
  errno = 0;
  unsigned long long v = strtoull(s, &end, 10);
  if (errno != 0 || !end || *end != '\0') return false;
  *out = (uint64_t)v;
  return true;
}

static bool parse_octal_mode(const char *s, uint32_t *out) {
  if (!s || s[0] == '\0' || s[0] == '-') return false;
  char *end = NULL;
  errno = 0;
  unsigned long v = strtoul(s, &end, 8);
  if (errno != 0 || !end || *end != '\0' || v > 07777UL) return false;
  *out = (uint32_t)v;
  return true;
}

/* Split `line` in-place into at most `max_fields` tab-delimited tokens; last field absorbs remaining tabs */
static size_t split_tabs_limit(char *line, char **fields, size_t max_fields) {
  size_t count = 0;
  char *p = line;
  while (count + 1 < max_fields) {
    fields[count++] = p;
    char *tab = strchr(p, '\t');
    if (!tab) return count;
    *tab = '\0';
    p = tab + 1;
  }
  fields[count++] = p;
  return count;
}

static bool load_manifest_v1_stat(const char *manifest_path, TreeList *out,
                                  struct stat *out_st, MemBuf *err) {
  treelist_init(out);

  int fd;
  do {
    fd = open(manifest_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) {
    set_errf(err, "open manifest \"%s\" failed: errno=%d (%s)",
             manifest_path, errno, strerror(errno));
    return false;
  }

  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    int e = errno ? errno : EINVAL;
    close(fd);
    set_errf(err, "manifest \"%s\" is not a regular file: errno=%d", manifest_path, e);
    return false;
  }
  if (out_st) *out_st = st;
  if (st.st_size < 0 || (uint64_t)st.st_size > MAX_MANIFEST_BYTES) {
    close(fd);
    set_errf(err, "manifest \"%s\" exceeds max size", manifest_path);
    return false;
  }

  size_t file_sz = (size_t)st.st_size;
  if (file_sz == 0) {
    close(fd);
    set_errf(err, "manifest \"%s\" is empty", manifest_path);
    return false;
  }

  char *buf = (char *)malloc(file_sz + 1U);
  if (!buf) {
    close(fd);
    set_errf(err, "out of memory reading manifest");
    return false;
  }
  size_t got = 0;
  while (got < file_sz) {
    ssize_t n = read(fd, buf + got, file_sz - got);
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = errno;
      free(buf);
      close(fd);
      set_errf(err, "read manifest failed: errno=%d (%s)", e, strerror(e));
      return false;
    }
    if (n == 0) break;
    got += (size_t)n;
  }
  close(fd);
  if (got != file_sz || buf[file_sz - 1] != '\0') {
    free(buf);
    set_errf(err, "manifest \"%s\" is truncated or not NUL-terminated", manifest_path);
    return false;
  }
  buf[file_sz] = '\0';

  /* Parse header: V1\t<snapStartSec>\t<snapStartNsec>\0 */
  size_t pos = 0;
  char *hdr = buf + pos;
  size_t hdr_len = strlen(hdr);
  pos += hdr_len + 1U;

  char *hfields[4];
  if (split_tabs_limit(hdr, hfields, 4) != 3 || strcmp(hfields[0], "V1") != 0 ||
      !parse_i64_strict(hfields[1], &out->snap_start_sec) ||
      !parse_i64_strict(hfields[2], &out->snap_start_nsec)) {
    free(buf);
    set_errf(err, "invalid V1 header in manifest \"%s\"", manifest_path);
    return false;
  }

  while (pos < file_sz) {
    char *rec = buf + pos;
    size_t rec_len = strlen(rec);
    pos += rec_len + 1U;
    if (rec_len == 0) continue;

    if (rec[0] == 'F' && rec[1] == '\t') {
      /* F\t<dev>\t<ino>\t<size>\t<modeOctal>\t<mSec>\t<mNsec>\t<cSec>\t<cNsec>\t<sha256>\t<relPath> */
      char *f[11];
      if (split_tabs_limit(rec, f, 11) != 11) {
        free(buf);
        treelist_free(out);
        set_errf(err, "malformed F record in manifest \"%s\"", manifest_path);
        return false;
      }
      TreeEntry te;
      memset(&te, 0, sizeof(te));
      te.kind = ENTRY_FILE;
      if (!parse_i64_strict(f[1], &te.dev) ||
          !parse_u64_strict(f[2], &te.ino) ||
          !parse_i64_strict(f[3], &te.size) ||
          te.size < 0 ||
          !parse_octal_mode(f[4], &te.mode) ||
          !parse_i64_strict(f[5], &te.mtime_sec) ||
          !parse_i64_strict(f[6], &te.mtime_nsec) ||
          !parse_i64_strict(f[7], &te.ctime_sec) ||
          !parse_i64_strict(f[8], &te.ctime_nsec) ||
          !is_valid_sha256_hex(f[9]) ||
          !is_safe_rel_path(f[10])) {
        free(buf);
        treelist_free(out);
        set_errf(err, "invalid F record fields in manifest \"%s\"", manifest_path);
        return false;
      }
      memcpy(te.sha256, f[9], 65);
      te.rel_path = xstrdup_n(f[10], strlen(f[10]));
      if (!te.rel_path || !treelist_push(out, &te)) {
        free(te.rel_path);
        free(buf);
        treelist_free(out);
        set_errf(err, "out of memory parsing manifest F record");
        return false;
      }
      out->file_count += 1;
      out->total_bytes += (uint64_t)te.size;
    } else if (rec[0] == 'L' && rec[1] == '\t') {
      /* L\t<modeOctal>\t<relPath>\0<linkTarget>\0 */
      char *f[3];
      if (split_tabs_limit(rec, f, 3) != 3 || pos >= file_sz) {
        free(buf);
        treelist_free(out);
        set_errf(err, "malformed L record in manifest \"%s\"", manifest_path);
        return false;
      }
      char *target = buf + pos;
      size_t target_len = strlen(target);
      pos += target_len + 1U;

      TreeEntry te;
      memset(&te, 0, sizeof(te));
      te.kind = ENTRY_SYMLINK;
      if (!parse_octal_mode(f[1], &te.mode) || !is_safe_rel_path(f[2])) {
        free(buf);
        treelist_free(out);
        set_errf(err, "invalid L record fields in manifest \"%s\"", manifest_path);
        return false;
      }
      te.rel_path = xstrdup_n(f[2], strlen(f[2]));
      te.link_target = xstrdup_n(target, target_len);
      if (!te.rel_path || !te.link_target || !treelist_push(out, &te)) {
        free(te.rel_path);
        free(te.link_target);
        free(buf);
        treelist_free(out);
        set_errf(err, "out of memory parsing manifest L record");
        return false;
      }
      out->file_count += 1;
    } else {
      free(buf);
      treelist_free(out);
      set_errf(err, "unknown record type '%c' in manifest \"%s\"", rec[0], manifest_path);
      return false;
    }
  }

  free(buf);
  treelist_sort(out);
  return true;
}

static bool load_manifest_v1(const char *manifest_path, TreeList *out, MemBuf *err) {
  return load_manifest_v1_stat(manifest_path, out, NULL, err);
}

/* ============================================================================
 * 4-Slot LRU In-Memory Manifest Cache (Used by `--daemon`)
 * ============================================================================ */

typedef struct {
  bool valid;
  uint64_t lru_tick;
  char *path;
  int64_t dev;
  uint64_t ino;
  int64_t size;
  int64_t mtime_sec;
  int64_t mtime_nsec;
  TreeList tree;
} ManifestCacheSlot;

typedef struct {
  ManifestCacheSlot slots[MANIFEST_CACHE_SLOTS];
  uint64_t tick;
} ManifestCache;

static void manifest_cache_init(ManifestCache *cache) {
  memset(cache, 0, sizeof(*cache));
}

static void manifest_cache_clear_slot(ManifestCacheSlot *slot) {
  free(slot->path);
  treelist_free(&slot->tree);
  memset(slot, 0, sizeof(*slot));
}

static void manifest_cache_free(ManifestCache *cache) {
  for (size_t i = 0; i < MANIFEST_CACHE_SLOTS; i++) {
    if (cache->slots[i].valid || cache->slots[i].path) {
      manifest_cache_clear_slot(&cache->slots[i]);
    }
  }
  cache->tick = 0;
}

static size_t manifest_cache_pick_slot(ManifestCache *cache, const char *path) {
  for (size_t i = 0; i < MANIFEST_CACHE_SLOTS; i++) {
    if (cache->slots[i].valid && cache->slots[i].path && strcmp(cache->slots[i].path, path) == 0) {
      return i;
    }
  }
  for (size_t i = 0; i < MANIFEST_CACHE_SLOTS; i++) {
    if (!cache->slots[i].valid) return i;
  }
  size_t victim = 0;
  for (size_t i = 1; i < MANIFEST_CACHE_SLOTS; i++) {
    if (cache->slots[i].lru_tick < cache->slots[victim].lru_tick) {
      victim = i;
    }
  }
  return victim;
}

static bool manifest_cache_get(ManifestCache *cache, const char *manifest_path,
                               const TreeList **out_tree, MemBuf *err) {
  struct stat st;
  if (lstat(manifest_path, &st) != 0) {
    set_errf(err, "lstat manifest \"%s\" failed: errno=%d (%s)",
             manifest_path, errno, strerror(errno));
    return false;
  }
  if (S_ISLNK(st.st_mode) || !S_ISREG(st.st_mode)) {
    set_errf(err, "manifest \"%s\" is not a regular non-symlink file", manifest_path);
    return false;
  }

  for (size_t i = 0; i < MANIFEST_CACHE_SLOTS; i++) {
    ManifestCacheSlot *s = &cache->slots[i];
    if (s->valid && s->path && strcmp(s->path, manifest_path) == 0 &&
        s->dev == (int64_t)st.st_dev &&
        s->ino == (uint64_t)st.st_ino &&
        s->size == (int64_t)st.st_size &&
        s->mtime_sec == (int64_t)st.st_mtimespec.tv_sec &&
        s->mtime_nsec == (int64_t)st.st_mtimespec.tv_nsec) {
      s->lru_tick = ++cache->tick;
      *out_tree = &s->tree;
      return true;
    }
  }

  TreeList loaded;
  struct stat loaded_st;
  if (!load_manifest_v1_stat(manifest_path, &loaded, &loaded_st, err)) {
    return false;
  }

  char *path_copy = xstrdup_n(manifest_path, strlen(manifest_path));
  if (!path_copy) {
    treelist_free(&loaded);
    set_errf(err, "out of memory caching manifest path");
    return false;
  }

  size_t idx = manifest_cache_pick_slot(cache, manifest_path);
  manifest_cache_clear_slot(&cache->slots[idx]);
  ManifestCacheSlot *dst = &cache->slots[idx];
  dst->valid = true;
  dst->lru_tick = ++cache->tick;
  dst->path = path_copy;
  dst->dev = (int64_t)loaded_st.st_dev;
  dst->ino = (uint64_t)loaded_st.st_ino;
  dst->size = (int64_t)loaded_st.st_size;
  dst->mtime_sec = (int64_t)loaded_st.st_mtimespec.tv_sec;
  dst->mtime_nsec = (int64_t)loaded_st.st_mtimespec.tv_nsec;
  dst->tree = loaded;
  *out_tree = &dst->tree;
  return true;
}

static void manifest_cache_put_owned(ManifestCache *cache, const char *manifest_path,
                                     TreeList *owned_tree) {
  if (!cache || !manifest_path || manifest_path[0] == '\0') {
    treelist_free(owned_tree);
    return;
  }
  struct stat st;
  if (lstat(manifest_path, &st) != 0 || S_ISLNK(st.st_mode) || !S_ISREG(st.st_mode)) {
    treelist_free(owned_tree);
    return;
  }
  char *path_copy = xstrdup_n(manifest_path, strlen(manifest_path));
  if (!path_copy) {
    treelist_free(owned_tree);
    return;
  }
  size_t idx = manifest_cache_pick_slot(cache, manifest_path);
  manifest_cache_clear_slot(&cache->slots[idx]);
  ManifestCacheSlot *dst = &cache->slots[idx];
  dst->valid = true;
  dst->lru_tick = ++cache->tick;
  dst->path = path_copy;
  dst->dev = (int64_t)st.st_dev;
  dst->ino = (uint64_t)st.st_ino;
  dst->size = (int64_t)st.st_size;
  dst->mtime_sec = (int64_t)st.st_mtimespec.tv_sec;
  dst->mtime_nsec = (int64_t)st.st_mtimespec.tv_nsec;
  dst->tree = *owned_tree;
  memset(owned_tree, 0, sizeof(*owned_tree));
}

static bool ensure_dir_no_symlink(const char *dir_path, mode_t mode, MemBuf *err) {
  struct stat st;
  if (lstat(dir_path, &st) == 0) {
    if (S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) {
      set_errf(err, "refusing symlink or non-directory path \"%s\"", dir_path);
      return false;
    }
    return true;
  }
  if (errno != ENOENT) {
    set_errf(err, "lstat \"%s\" failed: errno=%d (%s)", dir_path, errno, strerror(errno));
    return false;
  }
  if (mkdir(dir_path, mode) != 0 && errno != EEXIST) {
    set_errf(err, "mkdir \"%s\" failed: errno=%d (%s)", dir_path, errno, strerror(errno));
    return false;
  }
  if (lstat(dir_path, &st) != 0 || S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) {
    set_errf(err, "post-mkdir verification failed for \"%s\"", dir_path);
    return false;
  }
  return true;
}

static uint64_t g_tmp_seq = 0;

/*
 * Copy a single regular file safely (O_NOFOLLOW) to a newly created O_EXCL 0600 file while
 * computing its exact SHA-256 over the copied bytes in a single pass.
 */
static bool copy_and_hash_exclusive(const char *src_path, const char *dst_tmp,
                                    uint8_t *io_buf, size_t io_buf_sz,
                                    char out_hex[65], int64_t *out_bytes, MemBuf *err) {
  int src_fd;
  do {
    src_fd = open(src_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  } while (src_fd < 0 && errno == EINTR);
  if (src_fd < 0) {
    set_errf(err, "open src \"%s\" failed: errno=%d (%s)", src_path, errno, strerror(errno));
    return false;
  }
  struct stat st;
  if (fstat(src_fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    int e = errno ? errno : EINVAL;
    close(src_fd);
    set_errf(err, "src \"%s\" is not a regular file: errno=%d", src_path, e);
    return false;
  }

  int dst_fd;
  do {
    dst_fd = open(dst_tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  } while (dst_fd < 0 && errno == EINTR);
  if (dst_fd < 0) {
    int e = errno;
    close(src_fd);
    set_errf(err, "create tmp blob \"%s\" failed: errno=%d (%s)", dst_tmp, e, strerror(e));
    return false;
  }

  CC_SHA256_CTX ctx;
  CC_SHA256_Init(&ctx);
  int64_t total = 0;
  bool ok = true;

  for (;;) {
    ssize_t n = read(src_fd, io_buf, io_buf_sz);
    if (n < 0) {
      if (errno == EINTR) continue;
      set_errf(err, "read src \"%s\" failed: errno=%d (%s)", src_path, errno, strerror(errno));
      ok = false;
      break;
    }
    if (n == 0) break;
    if (!write_all_fd(dst_fd, io_buf, (size_t)n)) {
      set_errf(err, "write tmp blob \"%s\" failed: errno=%d (%s)", dst_tmp, errno, strerror(errno));
      ok = false;
      break;
    }
    CC_SHA256_Update(&ctx, io_buf, (CC_LONG)n);
    total += (int64_t)n;
  }

  if (ok && fchmod(dst_fd, 0400) != 0) {
    set_errf(err, "fchmod 0400 failed on \"%s\": errno=%d (%s)", dst_tmp, errno, strerror(errno));
    ok = false;
  }
  close(src_fd);
  if (close(dst_fd) != 0 && ok) {
    set_errf(err, "close tmp blob \"%s\" failed: errno=%d (%s)", dst_tmp, errno, strerror(errno));
    ok = false;
  }
  if (!ok) {
    unlink(dst_tmp);
    return false;
  }

  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(digest, &ctx);
  sha256_to_hex(digest, out_hex);
  if (out_bytes) *out_bytes = total;
  return true;
}

static bool write_file_atomic_0600(const char *dst_path, const uint8_t *data, size_t len, MemBuf *err) {
  struct stat st;
  if (lstat(dst_path, &st) == 0 && S_ISLNK(st.st_mode)) {
    set_errf(err, "refusing to overwrite symlink manifest target \"%s\"", dst_path);
    return false;
  }

  size_t dst_len = strlen(dst_path);
  char *tmp_path = (char *)malloc(dst_len + 64U);
  if (!tmp_path) {
    set_errf(err, "out of memory allocating temp manifest path");
    return false;
  }
  snprintf(tmp_path, dst_len + 64U, "%s.tmp.%ld.%" PRIu64, dst_path, (long)getpid(), ++g_tmp_seq);

  int fd;
  do {
    fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) {
    set_errf(err, "open temp manifest \"%s\" failed: errno=%d (%s)", tmp_path, errno, strerror(errno));
    free(tmp_path);
    return false;
  }

  bool ok = write_all_fd(fd, data, len);
  if (!ok) {
    set_errf(err, "write temp manifest \"%s\" failed: errno=%d (%s)", tmp_path, errno, strerror(errno));
  }
  if (ok) {
    int fsync_rc;
    do { fsync_rc = fsync(fd); } while (fsync_rc < 0 && errno == EINTR);
    if (fsync_rc != 0) {
      set_errf(err, "fsync temp manifest \"%s\" failed: errno=%d (%s)", tmp_path, errno, strerror(errno));
      ok = false;
    }
  }
  if (close(fd) != 0 && ok) {
    set_errf(err, "close temp manifest \"%s\" failed: errno=%d (%s)", tmp_path, errno, strerror(errno));
    ok = false;
  }
  if (ok && rename(tmp_path, dst_path) != 0) {
    set_errf(err, "rename temp manifest \"%s\" -> \"%s\" failed: errno=%d (%s)",
             tmp_path, dst_path, errno, strerror(errno));
    ok = false;
  }
  if (!ok) {
    unlink(tmp_path);
  }
  free(tmp_path);
  return ok;
}

/* ============================================================================
 * Subcommand Implementations (Shared by CLI & `--daemon`)
 * ============================================================================ */

static bool cmd_scan(const char *root_dir, MemBuf *out, MemBuf *err) {
  TreeList tree;
  if (!scan_tree(root_dir, &tree, err)) return false;

  for (size_t i = 0; i < tree.len; i++) {
    const TreeEntry *e = &tree.items[i];
    if (e->kind == ENTRY_FILE) {
      membuf_printf(out, "F\t%" PRId64 "\t%" PRIu64 "\t%" PRId64 "\t%o\t%" PRId64 "\t%" PRId64 "\t%" PRId64 "\t%" PRId64 "\t%s",
                    e->dev, e->ino, e->size, e->mode,
                    e->mtime_sec, e->mtime_nsec, e->ctime_sec, e->ctime_nsec,
                    e->rel_path);
      membuf_append_byte(out, 0);
    } else {
      membuf_printf(out, "L\t%o\t%s", e->mode, e->rel_path);
      membuf_append_byte(out, 0);
      membuf_append_cstr_nul(out, e->link_target);
    }
  }
  membuf_printf(out, "S\t%" PRIu64 "\t%" PRIu64 "\t%" PRId64 "\t%" PRId64,
                tree.file_count, tree.total_bytes, tree.snap_start_sec, tree.snap_start_nsec);
  membuf_append_byte(out, 0);

  treelist_free(&tree);
  if (out->oom) {
    set_errf(err, "out of memory formatting scan output");
    return false;
  }
  return true;
}

static bool cmd_hash_batch_list(const char *const *paths, size_t count,
                                uint8_t *io_buf, size_t io_buf_sz,
                                MemBuf *out, MemBuf *err) {
  for (size_t i = 0; i < count; i++) {
    const char *p = paths[i];
    if (!p || p[0] == '\0') {
      membuf_printf(out, "E\t%d", EINVAL);
      membuf_append_byte(out, 0);
      continue;
    }
    char hex[65];
    int64_t bytes = 0;
    int rc = hash_path_sha256(p, io_buf, io_buf_sz, hex, &bytes);
    if (rc == 0) {
      membuf_printf(out, "H\t%s\t%" PRId64, hex, bytes);
      membuf_append_byte(out, 0);
    } else {
      membuf_printf(out, "E\t%d", rc);
      membuf_append_byte(out, 0);
    }
  }
  if (out->oom) {
    set_errf(err, "out of memory formatting hash-batch output");
    return false;
  }
  return true;
}

static bool cmd_clone_batch_list(const char *const *paths, size_t count,
                                 bool skip_existing, MemBuf *out, MemBuf *err) {
  if ((count % 2U) != 0) {
    set_errf(err, "clone-batch requires even number of <src> <dst> paths (got %zu)", count);
    return false;
  }
  for (size_t i = 0; i < count; i += 2U) {
    const char *src = paths[i];
    const char *dst = paths[i + 1U];
    if (!src || src[0] == '\0' || !dst || dst[0] == '\0') {
      membuf_printf(out, "ERR\t%d", EINVAL);
      membuf_append_byte(out, 0);
      continue;
    }
    struct stat src_st;
    if (lstat(src, &src_st) != 0) {
      membuf_printf(out, "ERR\t%d", errno ? errno : EIO);
      membuf_append_byte(out, 0);
      continue;
    }
    if (S_ISLNK(src_st.st_mode)) {
      membuf_printf(out, "ERR\t%d", ELOOP);
      membuf_append_byte(out, 0);
      continue;
    }
    if (clonefile(src, dst, CLONE_NOFOLLOW) == 0) {
      membuf_append_cstr_nul(out, "OK");
    } else {
      int e = errno ? errno : EIO;
      if (e == EEXIST && skip_existing) {
        membuf_append_cstr_nul(out, "EXISTS");
      } else {
        membuf_printf(out, "ERR\t%d", e);
        membuf_append_byte(out, 0);
      }
    }
  }
  if (out->oom) {
    set_errf(err, "out of memory formatting clone-batch output");
    return false;
  }
  return true;
}

static bool cmd_diff(const char *live_dir, const char *snap_dir, bool strict_hash,
                     uint8_t *io_buf, size_t io_buf_sz, MemBuf *out, MemBuf *err) {
  TreeList live, snap;
  if (!scan_tree(live_dir, &live, err)) return false;
  if (!scan_tree(snap_dir, &snap, err)) {
    treelist_free(&live);
    return false;
  }

  size_t i = 0, j = 0;
  bool ok = true;
  while (i < live.len || j < snap.len) {
    int cmp;
    if (i < live.len && j < snap.len) {
      cmp = strcmp(live.items[i].rel_path, snap.items[j].rel_path);
    } else if (i < live.len) {
      cmp = -1;
    } else {
      cmp = 1;
    }

    if (cmp < 0) {
      membuf_printf(out, "A\t%s", live.items[i].rel_path);
      membuf_append_byte(out, 0);
      i++;
    } else if (cmp > 0) {
      membuf_printf(out, "D\t%s", snap.items[j].rel_path);
      membuf_append_byte(out, 0);
      j++;
    } else {
      const TreeEntry *le = &live.items[i];
      const TreeEntry *se = &snap.items[j];
      bool modified = false;

      if (le->kind != se->kind) {
        modified = true;
      } else if (le->kind == ENTRY_SYMLINK) {
        modified = (strcmp(le->link_target, se->link_target) != 0);
      } else if (le->size != se->size) {
        modified = true;
      } else if (le->size > 0) {
        if (!strict_hash && le->dev == se->dev && le->ino == se->ino) {
          modified = false;
        } else {
          char *la = join_path(live_dir, le->rel_path);
          char *sa = join_path(snap_dir, se->rel_path);
          if (!la || !sa) {
            free(la);
            free(sa);
            set_errf(err, "out of memory building diff paths");
            ok = false;
            break;
          }
          bool eq = false;
          ok = files_equal_content(la, sa, le->size, strict_hash, io_buf, io_buf_sz, &eq, err);
          free(la);
          free(sa);
          if (!ok) break;
          modified = !eq;
        }
      }

      if (modified) {
        membuf_printf(out, "M\t%s", le->rel_path);
        membuf_append_byte(out, 0);
      }
      i++;
      j++;
    }
  }

  treelist_free(&live);
  treelist_free(&snap);
  if (!ok) return false;

  membuf_append_cstr_nul(out, "END");
  if (out->oom) {
    set_errf(err, "out of memory formatting diff output");
    return false;
  }
  return true;
}

static int hex_nibble(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  return -1;
}

/* ============================================================================
 * Compact Open-Addressing Hash Table for Bulk `_objects/` Existence Checks
 * ============================================================================ */

typedef struct {
  uint64_t k[4];
  int64_t size; /* < 0 indicates an empty slot */
} ObjIndexSlot;

typedef struct {
  ObjIndexSlot *slots;
  size_t cap; /* power of 2 */
  size_t len;
} ObjIndex;

static bool parse_sha256_to_u64x4(const char *hex, uint64_t out[4]) {
  if (!hex) return false;
  for (size_t word = 0; word < 4; word++) {
    uint64_t acc = 0;
    for (size_t j = 0; j < 16; j++) {
      int nib = hex_nibble(hex[word * 16U + j]);
      if (nib < 0) return false;
      acc = (acc << 4) | (uint64_t)nib;
    }
    out[word] = acc;
  }
  return hex[64] == '\0';
}

static void obj_index_init_empty(ObjIndex *idx) {
  idx->slots = NULL;
  idx->cap = 0;
  idx->len = 0;
}

static void obj_index_free(ObjIndex *idx) {
  free(idx->slots);
  idx->slots = NULL;
  idx->cap = 0;
  idx->len = 0;
}

static bool obj_index_alloc(ObjIndex *idx, size_t cap_pow2) {
  ObjIndexSlot *slots = (ObjIndexSlot *)malloc(cap_pow2 * sizeof(ObjIndexSlot));
  if (!slots) return false;
  for (size_t i = 0; i < cap_pow2; i++) {
    slots[i].size = -1;
  }
  idx->slots = slots;
  idx->cap = cap_pow2;
  idx->len = 0;
  return true;
}

static bool obj_index_rehash(ObjIndex *idx, size_t new_cap) {
  ObjIndex next;
  if (!obj_index_alloc(&next, new_cap)) return false;
  size_t mask = new_cap - 1U;
  for (size_t i = 0; i < idx->cap; i++) {
    if (idx->slots[i].size < 0) continue;
    size_t pos = (size_t)(idx->slots[i].k[0] & (uint64_t)mask);
    while (next.slots[pos].size >= 0) {
      pos = (pos + 1U) & mask;
    }
    next.slots[pos] = idx->slots[i];
    next.len++;
  }
  free(idx->slots);
  *idx = next;
  return true;
}

static bool obj_index_insert(ObjIndex *idx, const uint64_t k[4], int64_t size) {
  if (size < 0) return true;
  if (idx->cap == 0) {
    if (!obj_index_alloc(idx, 1024U)) return false;
  } else if ((idx->len + 1U) * 2U >= idx->cap) {
    if (idx->cap > SIZE_MAX / (2U * sizeof(ObjIndexSlot))) return false;
    if (!obj_index_rehash(idx, idx->cap * 2U)) return false;
  }
  size_t mask = idx->cap - 1U;
  size_t pos = (size_t)(k[0] & (uint64_t)mask);
  for (;;) {
    ObjIndexSlot *s = &idx->slots[pos];
    if (s->size < 0) {
      s->k[0] = k[0];
      s->k[1] = k[1];
      s->k[2] = k[2];
      s->k[3] = k[3];
      s->size = size;
      idx->len++;
      return true;
    }
    if (s->k[0] == k[0] && s->k[1] == k[1] && s->k[2] == k[2] && s->k[3] == k[3]) {
      s->size = size;
      return true;
    }
    pos = (pos + 1U) & mask;
  }
}

static bool obj_index_contains(const ObjIndex *idx, const char sha_hex[65], int64_t expected_size) {
  if (!idx || idx->cap == 0 || expected_size < 0) return false;
  uint64_t k[4];
  if (!parse_sha256_to_u64x4(sha_hex, k)) return false;
  size_t mask = idx->cap - 1U;
  size_t pos = (size_t)(k[0] & (uint64_t)mask);
  for (;;) {
    const ObjIndexSlot *s = &idx->slots[pos];
    if (s->size < 0) return false;
    if (s->k[0] == k[0] && s->k[1] == k[1] && s->k[2] == k[2] && s->k[3] == k[3]) {
      return s->size == expected_size;
    }
    pos = (pos + 1U) & mask;
  }
}

/*
 * Bulk-scans existing 2-hex shard directories under `obj_fd` via getattrlistbulk(2),
 * populating an O(1) `(sha256 -> file_size)` open-addressing hash table (VREG only)
 * and marking `shard_ready[0..255]` for every real shard directory discovered.
 */
static bool build_objects_index(int obj_fd, size_t expected_items,
                                ObjIndex *idx, bool shard_ready[256], MemBuf *err) {
  obj_index_init_empty(idx);

  size_t init_cap = 1024U;
  while (init_cap < expected_items * 2U && init_cap < (1U << 22)) {
    init_cap <<= 1U;
  }
  if (!obj_index_alloc(idx, init_cap)) {
    set_errf(err, "out of memory allocating objects index");
    return false;
  }

  uint64_t *raw_buf = (uint64_t *)malloc(BULK_ATTR_BUF_SIZE);
  if (!raw_buf) {
    obj_index_free(idx);
    set_errf(err, "out of memory allocating objects scan buffer");
    return false;
  }

  /* 1. Discover existing 2-hex shard directories in obj_fd */
  char shards[256][3];
  size_t shard_count = 0;

  struct attrlist root_al;
  memset(&root_al, 0, sizeof(root_al));
  root_al.bitmapcount = ATTR_BIT_MAP_COUNT;
  root_al.commonattr =
      ATTR_CMN_RETURNED_ATTRS |
      ATTR_CMN_ERROR |
      ATTR_CMN_NAME |
      ATTR_CMN_OBJTYPE;

  bool ok = true;
  for (;;) {
    int count = getattrlistbulk(obj_fd, &root_al, raw_buf, BULK_ATTR_BUF_SIZE, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      set_errf(err, "getattrlistbulk on objectsDir failed: errno=%d (%s)", errno, strerror(errno));
      ok = false;
      break;
    }
    if (count == 0) break;

    const uint8_t *buf_end = (const uint8_t *)raw_buf + BULK_ATTR_BUF_SIZE;
    const uint8_t *cursor = (const uint8_t *)raw_buf;
    for (int i = 0; i < count; i++) {
      if ((size_t)(buf_end - cursor) < sizeof(uint32_t) + sizeof(attribute_set_t)) {
        ok = false;
        break;
      }
      uint32_t entry_len = 0;
      memcpy(&entry_len, cursor, sizeof(uint32_t));
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          (size_t)(buf_end - cursor) < entry_len) {
        ok = false;
        break;
      }
      const uint8_t *entry_end = cursor + entry_len;
      const uint8_t *p = cursor + sizeof(uint32_t);
      attribute_set_t ret;
      memcpy(&ret, p, sizeof(attribute_set_t));
      p += sizeof(attribute_set_t);

      if (ret.commonattr & ATTR_CMN_ERROR) {
        if ((size_t)(entry_end - p) < sizeof(uint32_t)) { ok = false; break; }
        uint32_t eerr = 0;
        memcpy(&eerr, p, sizeof(uint32_t));
        p += sizeof(uint32_t);
        if (eerr != 0) { cursor = entry_end; continue; }
      }
      const char *name = NULL;
      if (ret.commonattr & ATTR_CMN_NAME) {
        if ((size_t)(entry_end - p) < sizeof(attrreference_t)) { ok = false; break; }
        attrreference_t ref;
        memcpy(&ref, p, sizeof(attrreference_t));
        const uint8_t *base = p;
        p += sizeof(attrreference_t);
        if (ref.attr_dataoffset >= 0 && ref.attr_length > 0 &&
            (size_t)(entry_end - base) >= (size_t)ref.attr_dataoffset &&
            (size_t)(entry_end - (base + ref.attr_dataoffset)) >= (size_t)ref.attr_length) {
          const char *np = (const char *)(base + ref.attr_dataoffset);
          if (memchr(np, '\0', ref.attr_length) != NULL) name = np;
        }
      }
      fsobj_type_t objtype = VNON;
      if (ret.commonattr & ATTR_CMN_OBJTYPE) {
        if ((size_t)(entry_end - p) < sizeof(fsobj_type_t)) { ok = false; break; }
        memcpy(&objtype, p, sizeof(fsobj_type_t));
      }
      cursor = entry_end;

      if (objtype == VDIR && name && name[0] != '\0' && name[1] != '\0' && name[2] == '\0') {
        int hi = hex_nibble(name[0]);
        int lo = hex_nibble(name[1]);
        if (hi >= 0 && lo >= 0) {
          int sidx = (hi << 4) | lo;
          if (!shard_ready[sidx] && shard_count < 256U) {
            shard_ready[sidx] = true;
            shards[shard_count][0] = name[0];
            shards[shard_count][1] = name[1];
            shards[shard_count][2] = '\0';
            shard_count++;
          }
        }
      }
    }
    if (!ok) break;
  }

  /* 2. Bulk-scan each discovered 2-hex shard directory for VREG 64-hex blobs */
  struct attrlist shard_al;
  memset(&shard_al, 0, sizeof(shard_al));
  shard_al.bitmapcount = ATTR_BIT_MAP_COUNT;
  shard_al.commonattr =
      ATTR_CMN_RETURNED_ATTRS |
      ATTR_CMN_ERROR |
      ATTR_CMN_NAME |
      ATTR_CMN_OBJTYPE;
  shard_al.fileattr = ATTR_FILE_DATALENGTH;

  for (size_t s = 0; s < shard_count && ok; s++) {
    int sfd;
    do {
      sfd = openat(obj_fd, shards[s], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    } while (sfd < 0 && errno == EINTR);
    if (sfd < 0) {
      if (errno == ENOENT) {
        int hi = hex_nibble(shards[s][0]);
        int lo = hex_nibble(shards[s][1]);
        if (hi >= 0 && lo >= 0) shard_ready[(hi << 4) | lo] = false;
        continue;
      }
      set_errf(err, "openat CAS shard \"%s\" failed: errno=%d (%s)", shards[s], errno, strerror(errno));
      ok = false;
      break;
    }

    for (;;) {
      int count = getattrlistbulk(sfd, &shard_al, raw_buf, BULK_ATTR_BUF_SIZE, 0);
      if (count < 0) {
        if (errno == EINTR) continue;
        set_errf(err, "getattrlistbulk on CAS shard \"%s\" failed: errno=%d (%s)",
                 shards[s], errno, strerror(errno));
        ok = false;
        break;
      }
      if (count == 0) break;

      const uint8_t *buf_end = (const uint8_t *)raw_buf + BULK_ATTR_BUF_SIZE;
      const uint8_t *cursor = (const uint8_t *)raw_buf;
      for (int i = 0; i < count; i++) {
        if ((size_t)(buf_end - cursor) < sizeof(uint32_t) + sizeof(attribute_set_t)) {
          ok = false;
          break;
        }
        uint32_t entry_len = 0;
        memcpy(&entry_len, cursor, sizeof(uint32_t));
        if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
            (size_t)(buf_end - cursor) < entry_len) {
          ok = false;
          break;
        }
        const uint8_t *entry_end = cursor + entry_len;
        const uint8_t *p = cursor + sizeof(uint32_t);
        attribute_set_t ret;
        memcpy(&ret, p, sizeof(attribute_set_t));
        p += sizeof(attribute_set_t);

        if (ret.commonattr & ATTR_CMN_ERROR) {
          if ((size_t)(entry_end - p) < sizeof(uint32_t)) { ok = false; break; }
          uint32_t eerr = 0;
          memcpy(&eerr, p, sizeof(uint32_t));
          p += sizeof(uint32_t);
          if (eerr != 0) { cursor = entry_end; continue; }
        }
        const char *name = NULL;
        if (ret.commonattr & ATTR_CMN_NAME) {
          if ((size_t)(entry_end - p) < sizeof(attrreference_t)) { ok = false; break; }
          attrreference_t ref;
          memcpy(&ref, p, sizeof(attrreference_t));
          const uint8_t *base = p;
          p += sizeof(attrreference_t);
          if (ref.attr_dataoffset >= 0 && ref.attr_length > 0 &&
              (size_t)(entry_end - base) >= (size_t)ref.attr_dataoffset &&
              (size_t)(entry_end - (base + ref.attr_dataoffset)) >= (size_t)ref.attr_length) {
            const char *np = (const char *)(base + ref.attr_dataoffset);
            if (memchr(np, '\0', ref.attr_length) != NULL) name = np;
          }
        }
        fsobj_type_t objtype = VNON;
        if (ret.commonattr & ATTR_CMN_OBJTYPE) {
          if ((size_t)(entry_end - p) < sizeof(fsobj_type_t)) { ok = false; break; }
          memcpy(&objtype, p, sizeof(fsobj_type_t));
          p += sizeof(fsobj_type_t);
        }
        bool has_size = false;
        off_t data_len = 0;
        if (ret.fileattr & ATTR_FILE_DATALENGTH) {
          if ((size_t)(entry_end - p) < sizeof(off_t)) { ok = false; break; }
          memcpy(&data_len, p, sizeof(off_t));
          has_size = true;
        }
        cursor = entry_end;

        if (objtype != VREG || !name) continue;
        if (name[0] != shards[s][0] || name[1] != shards[s][1]) continue;
        uint64_t k[4];
        if (!parse_sha256_to_u64x4(name, k)) continue;
        if (!has_size) {
          struct stat st;
          if (fstatat(sfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(st.st_mode)) continue;
          data_len = st.st_size;
        }
        if (data_len >= 0 && !obj_index_insert(idx, k, (int64_t)data_len)) {
          set_errf(err, "out of memory growing objects index");
          ok = false;
          break;
        }
      }
      if (!ok) break;
    }

    close(sfd);
  }

  free(raw_buf);
  if (!ok) {
    obj_index_free(idx);
    return false;
  }
  return true;
}

static bool blob_exists_regular_at(int obj_fd, const char sha256[65], int64_t expected_size) {
  if (!is_valid_sha256_hex(sha256)) return false;
  char rel_blob[72];
  snprintf(rel_blob, sizeof(rel_blob), "%c%c/%s", sha256[0], sha256[1], sha256);
  struct stat st;
  return (fstatat(obj_fd, rel_blob, &st, AT_SYMLINK_NOFOLLOW) == 0 &&
          S_ISREG(st.st_mode) &&
          (int64_t)st.st_size == expected_size);
}

static bool ensure_shard_dir_at(int obj_fd, const char sha256[65], bool shard_ready[256], MemBuf *err) {
  int hi = hex_nibble(sha256[0]);
  int lo = hex_nibble(sha256[1]);
  if (hi < 0 || lo < 0) {
    set_errf(err, "invalid sha256 prefix for shard dir");
    return false;
  }
  int idx = (hi << 4) | lo;
  if (shard_ready[idx]) return true;

  char shard[3] = { sha256[0], sha256[1], '\0' };
  struct stat st;
  if (fstatat(obj_fd, shard, &st, AT_SYMLINK_NOFOLLOW) == 0) {
    if (S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) {
      set_errf(err, "refusing symlink or non-directory CAS shard \"%s\"", shard);
      return false;
    }
    shard_ready[idx] = true;
    return true;
  }
  if (errno != ENOENT) {
    set_errf(err, "fstatat CAS shard \"%s\" failed: errno=%d (%s)", shard, errno, strerror(errno));
    return false;
  }
  if (mkdirat(obj_fd, shard, 0700) != 0 && errno != EEXIST) {
    set_errf(err, "mkdirat CAS shard \"%s\" failed: errno=%d (%s)", shard, errno, strerror(errno));
    return false;
  }
  if (fstatat(obj_fd, shard, &st, AT_SYMLINK_NOFOLLOW) != 0 ||
      S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) {
    set_errf(err, "post-mkdirat verification failed for CAS shard \"%s\"", shard);
    return false;
  }
  shard_ready[idx] = true;
  return true;
}

static bool cmd_cas_seal(const char *live_dir, const char *objects_dir,
                         const char *prev_manifest_arg, const char *new_manifest_out,
                         bool copy_fallback, ManifestCache *cache,
                         uint8_t *io_buf, size_t io_buf_sz,
                         MemBuf *out, MemBuf *err) {
  if (!ensure_dir_no_symlink(objects_dir, 0700, err)) return false;

  int obj_fd;
  do {
    obj_fd = open(objects_dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  } while (obj_fd < 0 && errno == EINTR);
  if (obj_fd < 0) {
    set_errf(err, "open objectsDir \"%s\" failed: errno=%d (%s)", objects_dir, errno, strerror(errno));
    return false;
  }

  TreeList prev_local;
  treelist_init(&prev_local);
  const TreeList *prev_ptr = NULL;
  if (prev_manifest_arg && prev_manifest_arg[0] != '\0' && strcmp(prev_manifest_arg, "-") != 0) {
    MemBuf prev_err;
    membuf_init(&prev_err);
    if (cache) {
      if (!manifest_cache_get(cache, prev_manifest_arg, &prev_ptr, &prev_err)) {
        prev_ptr = NULL;
      }
    } else if (load_manifest_v1(prev_manifest_arg, &prev_local, &prev_err)) {
      prev_ptr = &prev_local;
    } else {
      /* Fail-closed for reuse: ignore unreadable/corrupt prev manifest and re-hash cleanly */
      treelist_free(&prev_local);
      prev_ptr = NULL;
    }
    membuf_free(&prev_err);
  }

  TreeList live;
  if (!scan_tree(live_dir, &live, err)) {
    treelist_free(&prev_local);
    close(obj_fd);
    return false;
  }

  bool shard_ready[256];
  memset(shard_ready, 0, sizeof(shard_ready));

  ObjIndex obj_idx;
  obj_index_init_empty(&obj_idx);
  bool use_obj_index = false;
  if (prev_ptr && live.len >= BULK_OBJ_INDEX_THRESHOLD) {
    if (!build_objects_index(obj_fd, live.len, &obj_idx, shard_ready, err)) {
      treelist_free(&live);
      treelist_free(&prev_local);
      close(obj_fd);
      return false;
    }
    use_obj_index = true;
  }

  MemBuf manifest_buf;
  membuf_init(&manifest_buf);
  membuf_printf(&manifest_buf, "V1\t%" PRId64 "\t%" PRId64, live.snap_start_sec, live.snap_start_nsec);
  membuf_append_byte(&manifest_buf, 0);

  uint64_t reused_count = 0;
  uint64_t cloned_count = 0;
  bool used_copy_fallback = false;
  bool ok = true;
  size_t pj = 0;
  pid_t my_pid = getpid();

  for (size_t i = 0; i < live.len; i++) {
    TreeEntry *cur = &live.items[i];

    if (cur->kind == ENTRY_SYMLINK) {
      membuf_printf(&manifest_buf, "L\t%o\t%s", cur->mode, cur->rel_path);
      membuf_append_byte(&manifest_buf, 0);
      membuf_append_cstr_nul(&manifest_buf, cur->link_target);
      continue;
    }

    /* Advance sorted prev pointer to matching rel_path */
    const TreeEntry *prev_match = NULL;
    if (prev_ptr) {
      while (pj < prev_ptr->len) {
        int c = strcmp(prev_ptr->items[pj].rel_path, cur->rel_path);
        if (c < 0) {
          pj++;
        } else {
          if (c == 0 && prev_ptr->items[pj].kind == ENTRY_FILE) {
            prev_match = &prev_ptr->items[pj];
          }
          break;
        }
      }
    }

    bool reused = false;
    if (prev_match &&
        cur->dev == prev_match->dev &&
        cur->ino == prev_match->ino &&
        cur->size == prev_match->size &&
        cur->mode == prev_match->mode &&
        cur->mtime_sec == prev_match->mtime_sec &&
        cur->mtime_nsec == prev_match->mtime_nsec &&
        cur->ctime_sec == prev_match->ctime_sec &&
        cur->ctime_nsec == prev_match->ctime_nsec &&
        is_non_racy(cur->mtime_nsec, cur->ctime_sec, cur->ctime_nsec,
                    prev_ptr->snap_start_sec, prev_ptr->snap_start_nsec) &&
        (use_obj_index
             ? obj_index_contains(&obj_idx, prev_match->sha256, cur->size)
             : blob_exists_regular_at(obj_fd, prev_match->sha256, cur->size))) {
      memcpy(cur->sha256, prev_match->sha256, 65);
      reused = true;
      reused_count++;
    }

    if (!reused) {
      char *live_path = join_path(live_dir, cur->rel_path);
      if (!live_path) {
        set_errf(err, "out of memory building live file path");
        ok = false;
        break;
      }

      /* Open O_RDONLY|O_NOFOLLOW, verify S_ISREG, and compute CC_SHA256 in a single pass */
      int src_fd;
      do {
        src_fd = open(live_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
      } while (src_fd < 0 && errno == EINTR);
      if (src_fd < 0) {
        set_errf(err, "open live file \"%s\" failed: errno=%d (%s)",
                 live_path, errno, strerror(errno));
        free(live_path);
        ok = false;
        break;
      }

      struct stat st_before;
      if (fstat(src_fd, &st_before) != 0 || !S_ISREG(st_before.st_mode)) {
        int e = errno ? errno : EINVAL;
        close(src_fd);
        set_errf(err, "live file \"%s\" is not a regular file: errno=%d", live_path, e);
        free(live_path);
        ok = false;
        break;
      }

      char sha_hex[65];
      int64_t sealed_bytes = 0;
      int hrc = hash_fd_sha256(src_fd, io_buf, io_buf_sz, sha_hex, &sealed_bytes);
      if (hrc != 0) {
        close(src_fd);
        set_errf(err, "hash live file \"%s\" failed: errno=%d (%s)",
                 live_path, hrc, strerror(hrc));
        free(live_path);
        ok = false;
        break;
      }

      /* Dedup fast-path: if immutable blob already exists with matching size, 0 clonefile! */
      if (blob_exists_regular_at(obj_fd, sha_hex, sealed_bytes)) {
        close(src_fd);
        free(live_path);
        if (sealed_bytes != cur->size ||
            (int64_t)st_before.st_mtimespec.tv_sec != cur->mtime_sec ||
            (int64_t)st_before.st_mtimespec.tv_nsec != cur->mtime_nsec) {
          if (sealed_bytes != cur->size) {
            live.total_bytes = live.total_bytes - (uint64_t)(cur->size > 0 ? cur->size : 0) + (uint64_t)sealed_bytes;
            cur->size = sealed_bytes;
          }
          cur->ctime_sec = live.snap_start_sec;
          cur->ctime_nsec = live.snap_start_nsec;
        }
        memcpy(cur->sha256, sha_hex, 65);
      } else {
        if (!ensure_shard_dir_at(obj_fd, sha_hex, shard_ready, err)) {
          close(src_fd);
          free(live_path);
          ok = false;
          break;
        }

        char shard_tmp[72];
        snprintf(shard_tmp, sizeof(shard_tmp), "%c%c/.tmp.%ld.%" PRIu64,
                 sha_hex[0], sha_hex[1], (long)my_pid, ++g_tmp_seq);

        bool mtime_drifted =
            (int64_t)st_before.st_mtimespec.tv_sec != cur->mtime_sec ||
            (int64_t)st_before.st_mtimespec.tv_nsec != cur->mtime_nsec;

        if (clonefileat(AT_FDCWD, live_path, obj_fd, shard_tmp, CLONE_NOFOLLOW) == 0) {
          /* Detect in-place write OR atomic rename swap between hash and clonefile */
          struct stat st_after, st_tmp, st_live_now;
          bool raced = false;
          if (fstat(src_fd, &st_after) != 0 ||
              lstat(live_path, &st_live_now) != 0 ||
              fstatat(obj_fd, shard_tmp, &st_tmp, AT_SYMLINK_NOFOLLOW) != 0 ||
              !S_ISREG(st_tmp.st_mode)) {
            raced = true;
          } else if (st_live_now.st_dev != st_before.st_dev ||
                     st_live_now.st_ino != st_before.st_ino ||
                     st_after.st_size != sealed_bytes ||
                     st_tmp.st_size != sealed_bytes ||
                     st_after.st_mtimespec.tv_sec != st_before.st_mtimespec.tv_sec ||
                     st_after.st_mtimespec.tv_nsec != st_before.st_mtimespec.tv_nsec ||
                     st_after.st_ctimespec.tv_sec != st_before.st_ctimespec.tv_sec ||
                     st_after.st_ctimespec.tv_nsec != st_before.st_ctimespec.tv_nsec ||
                     st_tmp.st_mtimespec.tv_sec != st_before.st_mtimespec.tv_sec ||
                     st_tmp.st_mtimespec.tv_nsec != st_before.st_mtimespec.tv_nsec) {
            raced = true;
          }
          close(src_fd);
          src_fd = -1;

          if (raced) {
            /* Concurrent write detected: re-hash the frozen tmp clone itself so CAS key == bytes! */
            mtime_drifted = true;
            int tfd;
            do {
              tfd = openat(obj_fd, shard_tmp, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
            } while (tfd < 0 && errno == EINTR);
            int rrc = (tfd < 0) ? (errno ? errno : EIO) : 0;
            if (rrc == 0) {
              struct stat rtst;
              if (fstat(tfd, &rtst) != 0 || !S_ISREG(rtst.st_mode)) {
                rrc = EINVAL;
              } else {
                rrc = hash_fd_sha256(tfd, io_buf, io_buf_sz, sha_hex, &sealed_bytes);
              }
              close(tfd);
            }
            if (rrc != 0) {
              unlinkat(obj_fd, shard_tmp, 0);
              set_errf(err, "failed re-hashing raced clone for \"%s\": errno=%d (%s)",
                       live_path, rrc, strerror(rrc));
              free(live_path);
              ok = false;
              break;
            }
            if (!ensure_shard_dir_at(obj_fd, sha_hex, shard_ready, err)) {
              unlinkat(obj_fd, shard_tmp, 0);
              free(live_path);
              ok = false;
              break;
            }
          }

          if (fchmodat(obj_fd, shard_tmp, 0400, AT_SYMLINK_NOFOLLOW) != 0) {
            int e = errno;
            unlinkat(obj_fd, shard_tmp, 0);
            set_errf(err, "fchmodat 0400 failed on cloned blob for \"%s\": errno=%d (%s)",
                     live_path, e, strerror(e));
            free(live_path);
            ok = false;
            break;
          }
        } else {
          int ce = errno;
          close(src_fd);
          src_fd = -1;
          if ((ce == EXDEV || ce == ENOTSUP || ce == EOPNOTSUPP) && copy_fallback) {
            char *tmp_full = join_path(objects_dir, shard_tmp);
            if (!tmp_full) {
              free(live_path);
              set_errf(err, "out of memory building fallback temp blob path");
              ok = false;
              break;
            }
            bool cp_ok = copy_and_hash_exclusive(live_path, tmp_full, io_buf, io_buf_sz,
                                                 sha_hex, &sealed_bytes, err);
            free(tmp_full);
            if (!cp_ok) {
              free(live_path);
              ok = false;
              break;
            }
            used_copy_fallback = true;
            if (!ensure_shard_dir_at(obj_fd, sha_hex, shard_ready, err)) {
              unlinkat(obj_fd, shard_tmp, 0);
              free(live_path);
              ok = false;
              break;
            }
          } else {
            set_errf(err, "clonefile \"%s\" -> CAS failed: errno=%d (%s)",
                     live_path, ce, strerror(ce));
            free(live_path);
            ok = false;
            break;
          }
        }

        free(live_path);

        if (sealed_bytes != cur->size || mtime_drifted) {
          if (sealed_bytes != cur->size) {
            live.total_bytes = live.total_bytes - (uint64_t)(cur->size > 0 ? cur->size : 0) + (uint64_t)sealed_bytes;
            cur->size = sealed_bytes;
          }
          cur->ctime_sec = live.snap_start_sec;
          cur->ctime_nsec = live.snap_start_nsec;
        }

        char rel_blob[72];
        snprintf(rel_blob, sizeof(rel_blob), "%c%c/%s", sha_hex[0], sha_hex[1], sha_hex);

        /* Same-shard atomic non-overwriting publish via APFS renameatx_np(RENAME_EXCL) */
        int pub_rc = renameatx_np(obj_fd, shard_tmp, obj_fd, rel_blob, RENAME_EXCL);
        int pub_err = (pub_rc == 0) ? 0 : errno;
        if (pub_rc != 0 && (pub_err == ENOTSUP || pub_err == EOPNOTSUPP)) {
          pub_rc = linkat(obj_fd, shard_tmp, obj_fd, rel_blob, 0);
          pub_err = (pub_rc == 0) ? 0 : errno;
          unlinkat(obj_fd, shard_tmp, 0);
        }

        if (pub_rc == 0) {
          cloned_count++;
        } else if (pub_err == EEXIST) {
          unlinkat(obj_fd, shard_tmp, 0);
          struct stat existing_st;
          if (fstatat(obj_fd, rel_blob, &existing_st, AT_SYMLINK_NOFOLLOW) != 0 ||
              !S_ISREG(existing_st.st_mode) ||
              (int64_t)existing_st.st_size != sealed_bytes) {
            set_errf(err, "CAS collision/corrupt existing blob \"%s\"", rel_blob);
            ok = false;
            break;
          }
        } else {
          unlinkat(obj_fd, shard_tmp, 0);
          set_errf(err, "publish CAS blob \"%s\" failed: errno=%d (%s)",
                   rel_blob, pub_err, strerror(pub_err));
          ok = false;
          break;
        }

        memcpy(cur->sha256, sha_hex, 65);
      }
    }

    membuf_printf(&manifest_buf,
                  "F\t%" PRId64 "\t%" PRIu64 "\t%" PRId64 "\t%o\t%" PRId64 "\t%" PRId64 "\t%" PRId64 "\t%" PRId64 "\t%s\t%s",
                  cur->dev, cur->ino, cur->size, cur->mode,
                  cur->mtime_sec, cur->mtime_nsec, cur->ctime_sec, cur->ctime_nsec,
                  cur->sha256, cur->rel_path);
    membuf_append_byte(&manifest_buf, 0);
  }

  obj_index_free(&obj_idx);
  close(obj_fd);

  if (ok && manifest_buf.oom) {
    set_errf(err, "out of memory building CAS manifest");
    ok = false;
  }

  if (ok) {
    ok = write_file_atomic_0600(new_manifest_out, manifest_buf.data, manifest_buf.len, err);
  }

  if (ok) {
    const char *method = used_copy_fallback ? "copy_fallback" : "apfs_clonefile";
    membuf_printf(out, "S\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\t%" PRIu64 "\t%s\t%" PRId64 "\t%" PRId64,
                  live.file_count, live.total_bytes, reused_count, cloned_count,
                  method, live.snap_start_sec, live.snap_start_nsec);
    membuf_append_byte(out, 0);
    if (out->oom) {
      set_errf(err, "out of memory formatting cas-seal summary");
      ok = false;
    }
  }

  membuf_free(&manifest_buf);
  treelist_free(&prev_local);
  if (ok && cache) {
    /* Move already-sorted sealed TreeList straight into daemon LRU cache (0 disk reads later!) */
    manifest_cache_put_owned(cache, new_manifest_out, &live);
  } else {
    treelist_free(&live);
  }
  return ok;
}

static bool cmd_diff_manifest(const char *live_dir, const char *manifest_path,
                              const char *objects_dir, bool strict_hash,
                              ManifestCache *cache,
                              uint8_t *io_buf, size_t io_buf_sz,
                              MemBuf *out, MemBuf *err) {
  TreeList man_local;
  treelist_init(&man_local);
  const TreeList *man_ptr = NULL;
  if (cache) {
    if (!manifest_cache_get(cache, manifest_path, &man_ptr, err)) return false;
  } else {
    if (!load_manifest_v1(manifest_path, &man_local, err)) return false;
    man_ptr = &man_local;
  }

  TreeList live;
  if (!scan_tree(live_dir, &live, err)) {
    treelist_free(&man_local);
    return false;
  }

  bool has_objects = (objects_dir && objects_dir[0] != '\0' && strcmp(objects_dir, "-") != 0);
  size_t olen = has_objects ? strlen(objects_dir) : 0U;

  size_t i = 0, j = 0;
  bool ok = true;
  while (i < live.len || j < man_ptr->len) {
    int cmp;
    if (i < live.len && j < man_ptr->len) {
      cmp = strcmp(live.items[i].rel_path, man_ptr->items[j].rel_path);
    } else if (i < live.len) {
      cmp = -1;
    } else {
      cmp = 1;
    }

    if (cmp < 0) {
      membuf_printf(out, "A\t%s", live.items[i].rel_path);
      membuf_append_byte(out, 0);
      i++;
    } else if (cmp > 0) {
      membuf_printf(out, "D\t%s", man_ptr->items[j].rel_path);
      membuf_append_byte(out, 0);
      j++;
    } else {
      const TreeEntry *le = &live.items[i];
      const TreeEntry *me = &man_ptr->items[j];
      bool modified = false;

      if (le->kind != me->kind) {
        modified = true;
      } else if (le->kind == ENTRY_SYMLINK) {
        modified = (strcmp(le->link_target, me->link_target) != 0);
      } else if (le->size != me->size) {
        modified = true;
      } else if (le->size > 0) {
        bool stat_clean =
            !strict_hash &&
            le->dev == me->dev &&
            le->ino == me->ino &&
            le->size == me->size &&
            le->mtime_sec == me->mtime_sec &&
            le->mtime_nsec == me->mtime_nsec &&
            le->ctime_sec == me->ctime_sec &&
            le->ctime_nsec == me->ctime_nsec &&
            is_non_racy(le->mtime_nsec, le->ctime_sec, le->ctime_nsec,
                        man_ptr->snap_start_sec, man_ptr->snap_start_nsec);
        if (!stat_clean) {
          char *live_path = join_path(live_dir, le->rel_path);
          if (!live_path) {
            set_errf(err, "out of memory building live path");
            ok = false;
            break;
          }

          bool proven_same = false;
          if (!strict_hash && has_objects) {
            char *blob_path = (char *)malloc(olen + 72U);
            if (blob_path) {
              snprintf(blob_path, olen + 72U, "%s/%c%c/%s",
                       objects_dir, me->sha256[0], me->sha256[1], me->sha256);
              int lfd, bfd;
              do { lfd = open(live_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC); } while (lfd < 0 && errno == EINTR);
              if (lfd >= 0) {
                do { bfd = open(blob_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC); } while (bfd < 0 && errno == EINTR);
                if (bfd >= 0) {
                  if (same_physical_extents_fds(lfd, bfd, le->size) == 1) {
                    proven_same = true;
                  }
                  close(bfd);
                }
                close(lfd);
              }
              free(blob_path);
            }
          }

          if (!proven_same) {
            char live_hex[65];
            int64_t read_bytes = 0;
            int rc = hash_path_sha256(live_path, io_buf, io_buf_sz, live_hex, &read_bytes);
            if (rc != 0) {
              set_errf(err, "hash live file \"%s\" failed: errno=%d (%s)",
                       live_path, rc, strerror(rc));
              free(live_path);
              ok = false;
              break;
            }
            modified = (read_bytes != me->size || strcmp(live_hex, me->sha256) != 0);
          }
          free(live_path);
        }
      }

      if (modified) {
        membuf_printf(out, "M\t%s", le->rel_path);
        membuf_append_byte(out, 0);
      }
      i++;
      j++;
    }
  }

  treelist_free(&live);
  treelist_free(&man_local);
  if (!ok) return false;

  membuf_append_cstr_nul(out, "END");
  if (out->oom) {
    set_errf(err, "out of memory formatting diff-manifest output");
    return false;
  }
  return true;
}

/* ============================================================================
 * O(K log N) Targeted Path Diff (`--diff-paths` / daemon `DIFF_PATHS`)
 * ============================================================================ */

static int cmp_rel_to_entry(const void *key, const void *elem) {
  const char *rel = (const char *)key;
  const TreeEntry *te = (const TreeEntry *)elem;
  return strcmp(rel, te->rel_path);
}

static const TreeEntry *manifest_find_exact(const TreeList *man, const char *rel) {
  if (!man || man->len == 0) return NULL;
  return (const TreeEntry *)bsearch(rel, man->items, man->len, sizeof(TreeEntry), cmp_rel_to_entry);
}

/*
 * Checks in O(log N) whether `rel` is a directory prefix in the sorted manifest
 * (i.e. there exists an entry starting with "<rel>/").
 */
static bool manifest_has_dir_prefix(const TreeList *man, const char *rel) {
  if (!man || man->len == 0) return false;
  size_t rlen = strlen(rel);
  size_t lo = 0;
  size_t hi = man->len;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2U;
    const char *s = man->items[mid].rel_path;
    int cmp = strncmp(s, rel, rlen);
    if (cmp < 0) {
      lo = mid + 1U;
    } else if (cmp > 0) {
      hi = mid;
    } else {
      unsigned char ch = (unsigned char)s[rlen];
      if (ch < (unsigned char)'/') {
        lo = mid + 1U;
      } else {
        hi = mid;
      }
    }
  }
  if (lo >= man->len) return false;
  const char *cand = man->items[lo].rel_path;
  return (strncmp(cand, rel, rlen) == 0 && cand[rlen] == '/');
}

/*
 * Classifies a candidate relative path for DIFF_PATHS:
 *   0 = UNSAFE (empty, leading/trailing '/', '//', '.', or '..' segment -> reject)
 *   2 = PROTECTED `.git` segment (case-insensitive -> skip silently)
 *   1 = SAFE relative path
 */
static int classify_diff_rel_path(const char *rel) {
  if (!rel || rel[0] == '\0' || rel[0] == '/') return 0;
  bool has_git = false;
  const char *p = rel;
  while (*p != '\0') {
    const char *slash = strchr(p, '/');
    size_t seg_len = slash ? (size_t)(slash - p) : strlen(p);
    if (seg_len == 0) return 0;
    if (seg_len == 1 && p[0] == '.') return 0;
    if (seg_len == 2 && p[0] == '.' && p[1] == '.') return 0;
    if (seg_len == 4 && strncasecmp(p, ".git", 4) == 0) has_git = true;
    if (!slash) break;
    p = slash + 1;
    if (*p == '\0') return 0; /* trailing slash */
  }
  return has_git ? 2 : 1;
}

typedef enum {
  PARENT_OK = 0,
  PARENT_MISSING = 1,
  PARENT_NEEDS_FULL = 2,
} ParentWalkStatus;

/*
 * Anchored traversal of ancestor directories strictly under `root_fd` with O_NOFOLLOW.
 * If PARENT_OK is returned and `*out_parent_fd != root_fd`, caller MUST close `*out_parent_fd`.
 */
static ParentWalkStatus walk_parent_dir_no_symlink(int root_fd, const char *rel,
                                                   int *out_parent_fd, const char **out_leaf) {
  const char *slash = strchr(rel, '/');
  if (!slash) {
    *out_parent_fd = root_fd;
    *out_leaf = rel;
    return PARENT_OK;
  }

  int cur_fd = root_fd;
  const char *p = rel;
  int depth = 0;

  while (slash) {
    if (++depth > MAX_SCAN_DEPTH) {
      if (cur_fd != root_fd) close(cur_fd);
      return PARENT_NEEDS_FULL;
    }
    size_t seg_len = (size_t)(slash - p);
    char *seg = xstrdup_n(p, seg_len);
    if (!seg) {
      if (cur_fd != root_fd) close(cur_fd);
      return PARENT_NEEDS_FULL;
    }

    struct stat pst;
    if (fstatat(cur_fd, seg, &pst, AT_SYMLINK_NOFOLLOW) != 0) {
      int e = errno;
      free(seg);
      if (cur_fd != root_fd) close(cur_fd);
      return (e == ENOENT) ? PARENT_MISSING : PARENT_NEEDS_FULL;
    }
    if (S_ISLNK(pst.st_mode) || !S_ISDIR(pst.st_mode)) {
      free(seg);
      if (cur_fd != root_fd) close(cur_fd);
      return PARENT_NEEDS_FULL;
    }

    int next_fd;
    do {
      next_fd = openat(cur_fd, seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    } while (next_fd < 0 && errno == EINTR);
    free(seg);
    if (cur_fd != root_fd) close(cur_fd);
    if (next_fd < 0) {
      return (errno == ENOENT) ? PARENT_MISSING : PARENT_NEEDS_FULL;
    }
    cur_fd = next_fd;
    p = slash + 1;
    slash = strchr(p, '/');
  }

  *out_parent_fd = cur_fd;
  *out_leaf = p;
  return PARENT_OK;
}

static bool cmd_diff_paths(const char *live_dir, const char *manifest_path,
                           const char *objects_dir,
                           const char *const *rel_paths, size_t rel_count,
                           ManifestCache *cache,
                           uint8_t *io_buf, size_t io_buf_sz,
                           MemBuf *out, MemBuf *err) {
  int root_fd;
  do {
    root_fd = open(live_dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  } while (root_fd < 0 && errno == EINTR);
  if (root_fd < 0) {
    set_errf(err, "open liveDir \"%s\" failed: errno=%d (%s)", live_dir, errno, strerror(errno));
    return false;
  }

  TreeList man_local;
  treelist_init(&man_local);
  const TreeList *man_ptr = NULL;
  if (cache) {
    if (!manifest_cache_get(cache, manifest_path, &man_ptr, err)) {
      close(root_fd);
      return false;
    }
  } else {
    if (!load_manifest_v1(manifest_path, &man_local, err)) {
      close(root_fd);
      return false;
    }
    man_ptr = &man_local;
  }

  bool has_objects = (objects_dir && objects_dir[0] != '\0' && strcmp(objects_dir, "-") != 0);
  size_t olen = has_objects ? strlen(objects_dir) : 0U;
  bool emitted_full = false;
  bool ok = true;

  for (size_t i = 0; i < rel_count; i++) {
    const char *rel = rel_paths[i];
    int pclass = classify_diff_rel_path(rel);
    if (pclass == 0) {
      set_errf(err, "unsafe relative path in diff-paths: \"%s\"", rel ? rel : "");
      ok = false;
      break;
    }
    if (pclass == 2) {
      continue; /* ignore case-insensitive `.git` */
    }

    if (manifest_has_dir_prefix(man_ptr, rel)) {
      if (!emitted_full) {
        membuf_append_cstr_nul(out, "FULL");
        emitted_full = true;
      }
      continue;
    }

    int parent_fd = -1;
    const char *leaf = NULL;
    ParentWalkStatus pws = walk_parent_dir_no_symlink(root_fd, rel, &parent_fd, &leaf);
    if (pws == PARENT_NEEDS_FULL) {
      if (!emitted_full) {
        membuf_append_cstr_nul(out, "FULL");
        emitted_full = true;
      }
      continue;
    }

    enum { LIVE_MISSING = 0, LIVE_FILE = 1, LIVE_SYMLINK = 2 } live_kind = LIVE_MISSING;
    struct stat lst;
    memset(&lst, 0, sizeof(lst));
    char *live_target = NULL;
    bool need_full_this = false;

    if (pws == PARENT_OK) {
      if (fstatat(parent_fd, leaf, &lst, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno == ENOENT) {
          live_kind = LIVE_MISSING;
        } else {
          need_full_this = true;
        }
      } else if (S_ISDIR(lst.st_mode)) {
        need_full_this = true;
      } else if (S_ISLNK(lst.st_mode)) {
        MemBuf link_err;
        membuf_init(&link_err);
        if (!readlinkat_checked(parent_fd, leaf, &live_target, &link_err)) {
          need_full_this = true;
        } else {
          live_kind = LIVE_SYMLINK;
        }
        membuf_free(&link_err);
      } else if (S_ISREG(lst.st_mode)) {
        live_kind = LIVE_FILE;
      } else {
        live_kind = LIVE_MISSING;
      }
    }

    if (need_full_this) {
      free(live_target);
      if (pws == PARENT_OK && parent_fd != root_fd) close(parent_fd);
      if (!emitted_full) {
        membuf_append_cstr_nul(out, "FULL");
        emitted_full = true;
      }
      continue;
    }

    const TreeEntry *me = manifest_find_exact(man_ptr, rel);
    char code = 'U';

    if (live_kind == LIVE_MISSING && !me) {
      code = 'U';
    } else if (live_kind != LIVE_MISSING && !me) {
      code = 'A';
    } else if (live_kind == LIVE_MISSING && me) {
      code = 'D';
    } else if ((live_kind == LIVE_FILE && me->kind != ENTRY_FILE) ||
               (live_kind == LIVE_SYMLINK && me->kind != ENTRY_SYMLINK)) {
      code = 'M';
    } else if (live_kind == LIVE_SYMLINK) {
      code = (strcmp(live_target, me->link_target) == 0) ? 'U' : 'M';
    } else {
      /* Both regular files */
      int64_t lsize = (int64_t)lst.st_size;
      if (lsize != me->size) {
        code = 'M';
      } else if (lsize == 0) {
        code = 'U';
      } else {
        bool stat_clean =
            (int64_t)lst.st_dev == me->dev &&
            (uint64_t)lst.st_ino == me->ino &&
            lsize == me->size &&
            (int64_t)lst.st_mtimespec.tv_sec == me->mtime_sec &&
            (int64_t)lst.st_mtimespec.tv_nsec == me->mtime_nsec &&
            (int64_t)lst.st_ctimespec.tv_sec == me->ctime_sec &&
            (int64_t)lst.st_ctimespec.tv_nsec == me->ctime_nsec &&
            is_non_racy((int64_t)lst.st_mtimespec.tv_nsec,
                        (int64_t)lst.st_ctimespec.tv_sec,
                        (int64_t)lst.st_ctimespec.tv_nsec,
                        man_ptr->snap_start_sec, man_ptr->snap_start_nsec);
        if (stat_clean) {
          code = 'U';
        } else {
          int lfd;
          do {
            lfd = openat(parent_fd, leaf, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
          } while (lfd < 0 && errno == EINTR);
          if (lfd < 0) {
            need_full_this = true;
          } else {
            bool proven_same = false;
            if (has_objects) {
              char *blob_path = (char *)malloc(olen + 72U);
              if (blob_path) {
                snprintf(blob_path, olen + 72U, "%s/%c%c/%s",
                         objects_dir, me->sha256[0], me->sha256[1], me->sha256);
                int bfd;
                do {
                  bfd = open(blob_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
                } while (bfd < 0 && errno == EINTR);
                if (bfd >= 0) {
                  if (same_physical_extents_fds(lfd, bfd, lsize) == 1) {
                    proven_same = true;
                  }
                  close(bfd);
                }
                free(blob_path);
              }
            }

            if (proven_same) {
              code = 'U';
            } else {
              char live_hex[65];
              int64_t read_bytes = 0;
              struct stat lfst;
              if (fstat(lfd, &lfst) != 0 || !S_ISREG(lfst.st_mode)) {
                need_full_this = true;
              } else if (hash_fd_sha256(lfd, io_buf, io_buf_sz, live_hex, &read_bytes) != 0) {
                need_full_this = true;
              } else {
                code = (read_bytes == me->size && strcmp(live_hex, me->sha256) == 0) ? 'U' : 'M';
              }
            }
            close(lfd);
          }
        }
      }
    }

    free(live_target);
    if (pws == PARENT_OK && parent_fd != root_fd) close(parent_fd);

    if (need_full_this) {
      if (!emitted_full) {
        membuf_append_cstr_nul(out, "FULL");
        emitted_full = true;
      }
    } else {
      membuf_printf(out, "%c\t%s", code, rel);
      membuf_append_byte(out, 0);
    }
  }

  close(root_fd);
  treelist_free(&man_local);
  if (!ok) return false;

  membuf_append_cstr_nul(out, "END");
  if (out->oom) {
    set_errf(err, "out of memory formatting diff-paths output");
    return false;
  }
  return true;
}

/* ============================================================================
 * Buffered Stdin NUL-Delimited Reader (Used by Batch CLIs & `--daemon`)
 * ============================================================================ */

typedef struct {
  int fd;
  uint8_t buf[STDIN_BUF_SIZE];
  size_t pos;
  size_t len;
  bool eof;
} FdReader;

static void fdr_init(FdReader *r, int fd) {
  r->fd = fd;
  r->pos = 0;
  r->len = 0;
  r->eof = false;
}

/*
 * Reads one NUL-terminated string into `dst` (which is reset first, includes trailing NUL).
 * Returns:
 *   1 if a complete NUL-terminated string was read,
 *   0 on clean EOF before reading any bytes,
 *  -1 on error / truncated string without NUL / exceeding max_len.
 */
static int fdr_read_nul_string(FdReader *r, MemBuf *dst, size_t max_len) {
  membuf_reset(dst);
  bool any_bytes = false;

  for (;;) {
    if (r->pos < r->len) {
      const uint8_t *avail = r->buf + r->pos;
      size_t avail_len = r->len - r->pos;
      const uint8_t *nul = (const uint8_t *)memchr(avail, '\0', avail_len);
      if (nul) {
        size_t chunk = (size_t)(nul - avail);
        if (dst->len + chunk > max_len) return -1;
        if (!membuf_append(dst, avail, chunk) || !membuf_append_byte(dst, 0)) return -1;
        r->pos += chunk + 1U;
        return 1;
      }
      if (dst->len + avail_len > max_len) return -1;
      if (!membuf_append(dst, avail, avail_len)) return -1;
      r->pos = r->len;
      any_bytes = true;
    }

    if (r->eof) {
      return any_bytes ? -1 : 0;
    }

    ssize_t n;
    do {
      n = read(r->fd, r->buf, sizeof(r->buf));
    } while (n < 0 && errno == EINTR);
    if (n < 0) return -1;
    if (n == 0) {
      r->eof = true;
      return any_bytes ? -1 : 0;
    }
    r->pos = 0;
    r->len = (size_t)n;
  }
}

static bool read_all_stdin_nul_strings(char ***out_list, size_t *out_count, MemBuf *err) {
  FdReader r;
  fdr_init(&r, STDIN_FILENO);
  MemBuf tok;
  membuf_init(&tok);

  char **list = NULL;
  size_t len = 0;
  size_t cap = 0;

  for (;;) {
    int rc = fdr_read_nul_string(&r, &tok, MAX_DAEMON_ARG_BYTES);
    if (rc == 0) break;
    if (rc < 0) {
      set_errf(err, "malformed or truncated NUL-delimited stdin input");
      for (size_t i = 0; i < len; i++) free(list[i]);
      free(list);
      membuf_free(&tok);
      return false;
    }
    if (len >= MAX_DAEMON_ARGC) {
      set_errf(err, "stdin item count exceeded limit %u", MAX_DAEMON_ARGC);
      for (size_t i = 0; i < len; i++) free(list[i]);
      free(list);
      membuf_free(&tok);
      return false;
    }
    char *copy = xstrdup_n((const char *)tok.data, tok.len > 0 ? tok.len - 1U : 0U);
    if (!copy) {
      set_errf(err, "out of memory reading stdin list");
      for (size_t i = 0; i < len; i++) free(list[i]);
      free(list);
      membuf_free(&tok);
      return false;
    }
    if (len == cap) {
      size_t next_cap = cap ? cap * 2U : 32U;
      char **next = (char **)realloc(list, next_cap * sizeof(char *));
      if (!next) {
        free(copy);
        set_errf(err, "out of memory growing stdin list");
        for (size_t i = 0; i < len; i++) free(list[i]);
        free(list);
        membuf_free(&tok);
        return false;
      }
      list = next;
      cap = next_cap;
    }
    list[len++] = copy;
  }

  membuf_free(&tok);
  *out_list = list;
  *out_count = len;
  return true;
}

/* ============================================================================
 * Persistent `--daemon` Request Loop
 * ============================================================================ */

static bool send_daemon_frame(const char *status, const MemBuf *payload) {
  char hdr[64];
  int hlen = snprintf(hdr, sizeof(hdr), "%s\t%zu\n", status, payload ? payload->len : (size_t)0);
  if (hlen <= 0 || (size_t)hlen >= sizeof(hdr)) return false;
  if (!write_all_fd(STDOUT_FILENO, (const uint8_t *)hdr, (size_t)hlen)) return false;
  if (payload && payload->len > 0) {
    if (!write_all_fd(STDOUT_FILENO, payload->data, payload->len)) return false;
  }
  return true;
}

static int run_daemon(uint8_t *io_buf, size_t io_buf_sz) {
  signal(SIGPIPE, SIG_IGN);

  FdReader reader;
  fdr_init(&reader, STDIN_FILENO);

  MemBuf tok, out, err;
  membuf_init(&tok);
  membuf_init(&out);
  membuf_init(&err);

  ManifestCache cache;
  manifest_cache_init(&cache);

  int exit_code = 0;

  for (;;) {
    int rc = fdr_read_nul_string(&reader, &tok, 1024U);
    if (rc == 0) {
      /* Clean stdin EOF -> exit 0 immediately, zero orphan processes */
      break;
    }
    if (rc < 0) {
      exit_code = 1;
      break;
    }
    char *cmd = xstrdup_n((const char *)tok.data, tok.len > 0 ? tok.len - 1U : 0U);
    if (!cmd) {
      exit_code = 1;
      break;
    }

    rc = fdr_read_nul_string(&reader, &tok, 64U);
    if (rc <= 0) {
      free(cmd);
      exit_code = (rc == 0) ? 0 : 1;
      break;
    }
    uint64_t argc_u64 = 0;
    if (!parse_u64_strict((const char *)tok.data, &argc_u64) || argc_u64 > MAX_DAEMON_ARGC) {
      free(cmd);
      exit_code = 1;
      break;
    }
    size_t argc_req = (size_t)argc_u64;

    char **args = NULL;
    if (argc_req > 0) {
      args = (char **)calloc(argc_req, sizeof(char *));
      if (!args) {
        free(cmd);
        exit_code = 1;
        break;
      }
      bool read_ok = true;
      for (size_t i = 0; i < argc_req; i++) {
        int arc = fdr_read_nul_string(&reader, &tok, MAX_DAEMON_ARG_BYTES);
        if (arc <= 0) {
          read_ok = false;
          break;
        }
        args[i] = xstrdup_n((const char *)tok.data, tok.len > 0 ? tok.len - 1U : 0U);
        if (!args[i]) {
          read_ok = false;
          break;
        }
      }
      if (!read_ok) {
        for (size_t i = 0; i < argc_req; i++) free(args[i]);
        free(args);
        free(cmd);
        exit_code = 1;
        break;
      }
    }

    membuf_reset(&out);
    membuf_reset(&err);

    if (strcmp(cmd, "QUIT") == 0) {
      (void)send_daemon_frame("OK", &out);
      for (size_t i = 0; i < argc_req; i++) free(args[i]);
      free(args);
      free(cmd);
      break;
    }

    bool ok = false;
    if (strcmp(cmd, "SCAN") == 0) {
      if (argc_req != 1) {
        set_errf(&err, "SCAN expects 1 arg (<rootDir>), got %zu", argc_req);
      } else {
        ok = cmd_scan(args[0], &out, &err);
      }
    } else if (strcmp(cmd, "DIFF") == 0) {
      if (argc_req != 2 && !(argc_req == 3 && strcmp(args[2], "--strict-hash") == 0)) {
        set_errf(&err, "DIFF expects <liveDir> <snapDir> [--strict-hash]");
      } else {
        bool strict = (argc_req == 3);
        ok = cmd_diff(args[0], args[1], strict, io_buf, io_buf_sz, &out, &err);
      }
    } else if (strcmp(cmd, "DIFF_MANIFEST") == 0) {
      if (argc_req != 3 && !(argc_req == 4 && strcmp(args[3], "--strict-hash") == 0)) {
        set_errf(&err, "DIFF_MANIFEST expects <liveDir> <manifestPath> <objectsDir> [--strict-hash]");
      } else {
        bool strict = (argc_req == 4);
        ok = cmd_diff_manifest(args[0], args[1], args[2], strict, &cache, io_buf, io_buf_sz, &out, &err);
      }
    } else if (strcmp(cmd, "DIFF_PATHS") == 0) {
      if (argc_req < 3) {
        set_errf(&err, "DIFF_PATHS expects <liveDir> <manifestPath> <objectsDir> [<relPath> ...]");
      } else {
        ok = cmd_diff_paths(args[0], args[1], args[2],
                            (const char *const *)(args + 3), argc_req - 3U,
                            &cache, io_buf, io_buf_sz, &out, &err);
      }
    } else if (strcmp(cmd, "CAS_SEAL") == 0) {
      if (argc_req != 4 && !(argc_req == 5 && strcmp(args[4], "--copy-fallback") == 0)) {
        set_errf(&err, "CAS_SEAL expects <liveDir> <objectsDir> <prevManifestOrDash> <newManifestOut> [--copy-fallback]");
      } else {
        bool fallback = (argc_req == 5);
        ok = cmd_cas_seal(args[0], args[1], args[2], args[3], fallback, &cache, io_buf, io_buf_sz, &out, &err);
      }
    } else if (strcmp(cmd, "HASH_BATCH") == 0) {
      ok = cmd_hash_batch_list((const char *const *)args, argc_req, io_buf, io_buf_sz, &out, &err);
    } else if (strcmp(cmd, "CLONE_BATCH") == 0) {
      bool skip_existing = false;
      size_t start_idx = 0;
      if (argc_req >= 1 && strcmp(args[0], "--skip-existing") == 0) {
        skip_existing = true;
        start_idx = 1;
      }
      ok = cmd_clone_batch_list((const char *const *)(args + start_idx), argc_req - start_idx,
                                skip_existing, &out, &err);
    } else {
      set_errf(&err, "unknown daemon command \"%s\"", cmd);
    }

    for (size_t i = 0; i < argc_req; i++) free(args[i]);
    free(args);
    free(cmd);

    bool sent = ok ? send_daemon_frame("OK", &out) : send_daemon_frame("ERR", &err);
    if (!sent) {
      break;
    }
  }

  manifest_cache_free(&cache);
  membuf_free(&tok);
  membuf_free(&out);
  membuf_free(&err);
  return exit_code;
}

/* ============================================================================
 * Legacy 2-Arg CLI (`batonpass-clone <src> <dst>`)
 * ============================================================================ */

static int run_legacy_clone(const char *src, const char *dst) {
  if (!src || src[0] == '\0' || !dst || dst[0] == '\0') {
    fprintf(stderr, "batonpass-clone: src and dst must be non-empty paths\n");
    return 2;
  }

  struct stat src_st;
  if (lstat(src, &src_st) != 0) {
    int err = errno;
    fprintf(stderr, "batonpass-clone: cannot lstat src \"%s\": errno=%d (%s)\n", src, err, strerror(err));
    return 1;
  }

  if (S_ISLNK(src_st.st_mode)) {
    fprintf(stderr, "batonpass-clone: refusing top-level symlink src \"%s\"\n", src);
    return 3;
  }

  struct stat dst_st;
  if (lstat(dst, &dst_st) == 0) {
    fprintf(stderr, "batonpass-clone: dst already exists \"%s\": errno=%d (%s)\n", dst, EEXIST, strerror(EEXIST));
    return 1;
  } else if (errno != ENOENT) {
    int err = errno;
    fprintf(stderr, "batonpass-clone: cannot check dst \"%s\": errno=%d (%s)\n", dst, err, strerror(err));
    return 1;
  }

  if (clonefile(src, dst, CLONE_NOFOLLOW) != 0) {
    int err = errno;
    fprintf(stderr, "batonpass-clone: clonefile failed (src=\"%s\", dst=\"%s\"): errno=%d (%s)\n",
            src, dst, err, strerror(err));
    return 1;
  }

  return 0;
}

/* ============================================================================
 * Main Entrypoint
 * ============================================================================ */

static void print_usage(const char *prog) {
  fprintf(stderr,
          "Usage:\n"
          "  %s <src> <dst>\n"
          "  %s --scan <rootDir>\n"
          "  %s --hash-batch\n"
          "  %s --clone-batch [--skip-existing]\n"
          "  %s --diff <liveDir> <snapDir> [--strict-hash]\n"
          "  %s --cas-seal <liveDir> <objectsDir> <prevManifestOrDash> <newManifestOut> [--copy-fallback]\n"
          "  %s --diff-manifest <liveDir> <manifestPath> <objectsDir> [--strict-hash]\n"
          "  %s --diff-paths <liveDir> <manifestPath> <objectsDir> <relPath1> [<relPath2> ...]\n"
          "  %s --daemon\n",
          prog, prog, prog, prog, prog, prog, prog, prog, prog);
}

int main(int argc, char *argv[]) {
  const char *prog = (argc > 0 && argv[0]) ? argv[0] : "batonpass-clone";
  if (argc < 2) {
    print_usage(prog);
    return 2;
  }

  const char *sub = argv[1];
  bool is_subcommand =
      strcmp(sub, "--scan") == 0 ||
      strcmp(sub, "--hash-batch") == 0 ||
      strcmp(sub, "--clone-batch") == 0 ||
      strcmp(sub, "--diff") == 0 ||
      strcmp(sub, "--cas-seal") == 0 ||
      strcmp(sub, "--diff-manifest") == 0 ||
      strcmp(sub, "--diff-paths") == 0 ||
      strcmp(sub, "--daemon") == 0;

  if (!is_subcommand) {
    if (argc != 3) {
      print_usage(prog);
      return 2;
    }
    return run_legacy_clone(argv[1], argv[2]);
  }

  uint8_t *io_buf = (uint8_t *)malloc(HASH_IO_BUF_SIZE);
  if (!io_buf) {
    fprintf(stderr, "batonpass-clone: out of memory allocating 256 KiB I/O buffer\n");
    return 1;
  }

  if (strcmp(sub, "--daemon") == 0) {
    if (argc != 2) {
      free(io_buf);
      print_usage(prog);
      return 2;
    }
    int rc = run_daemon(io_buf, HASH_IO_BUF_SIZE);
    free(io_buf);
    return rc;
  }

  MemBuf out, err;
  membuf_init(&out);
  membuf_init(&err);
  bool ok = false;
  int usage_err = 0;

  if (strcmp(sub, "--scan") == 0) {
    if (argc != 3) {
      usage_err = 1;
    } else {
      ok = cmd_scan(argv[2], &out, &err);
    }
  } else if (strcmp(sub, "--hash-batch") == 0) {
    if (argc != 2) {
      usage_err = 1;
    } else {
      char **paths = NULL;
      size_t count = 0;
      if (read_all_stdin_nul_strings(&paths, &count, &err)) {
        ok = cmd_hash_batch_list((const char *const *)paths, count, io_buf, HASH_IO_BUF_SIZE, &out, &err);
        for (size_t i = 0; i < count; i++) free(paths[i]);
        free(paths);
      }
    }
  } else if (strcmp(sub, "--clone-batch") == 0) {
    bool skip_existing = false;
    if (argc == 3 && strcmp(argv[2], "--skip-existing") == 0) {
      skip_existing = true;
    } else if (argc != 2) {
      usage_err = 1;
    }
    if (!usage_err) {
      char **paths = NULL;
      size_t count = 0;
      if (read_all_stdin_nul_strings(&paths, &count, &err)) {
        ok = cmd_clone_batch_list((const char *const *)paths, count, skip_existing, &out, &err);
        for (size_t i = 0; i < count; i++) free(paths[i]);
        free(paths);
      }
    }
  } else if (strcmp(sub, "--diff") == 0) {
    bool strict_hash = false;
    if (argc == 5 && strcmp(argv[4], "--strict-hash") == 0) {
      strict_hash = true;
    } else if (argc != 4) {
      usage_err = 1;
    }
    if (!usage_err) {
      ok = cmd_diff(argv[2], argv[3], strict_hash, io_buf, HASH_IO_BUF_SIZE, &out, &err);
    }
  } else if (strcmp(sub, "--cas-seal") == 0) {
    bool copy_fallback = false;
    if (argc == 7 && strcmp(argv[6], "--copy-fallback") == 0) {
      copy_fallback = true;
    } else if (argc != 6) {
      usage_err = 1;
    }
    if (!usage_err) {
      ok = cmd_cas_seal(argv[2], argv[3], argv[4], argv[5], copy_fallback, NULL,
                        io_buf, HASH_IO_BUF_SIZE, &out, &err);
    }
  } else if (strcmp(sub, "--diff-manifest") == 0) {
    bool strict_hash = false;
    if (argc == 6 && strcmp(argv[5], "--strict-hash") == 0) {
      strict_hash = true;
    } else if (argc != 5) {
      usage_err = 1;
    }
    if (!usage_err) {
      ok = cmd_diff_manifest(argv[2], argv[3], argv[4], strict_hash, NULL,
                             io_buf, HASH_IO_BUF_SIZE, &out, &err);
    }
  } else if (strcmp(sub, "--diff-paths") == 0) {
    if (argc < 5) {
      usage_err = 1;
    } else {
      ok = cmd_diff_paths(argv[2], argv[3], argv[4],
                          (const char *const *)(argv + 5), (size_t)(argc - 5),
                          NULL, io_buf, HASH_IO_BUF_SIZE, &out, &err);
    }
  }

  int rc = 0;
  if (usage_err) {
    print_usage(prog);
    rc = 2;
  } else if (!ok) {
    fprintf(stderr, "batonpass-clone: %.*s\n", (int)err.len, err.data ? (const char *)err.data : "unknown error");
    rc = 1;
  } else if (out.len > 0 && !write_all_fd(STDOUT_FILENO, out.data, out.len)) {
    fprintf(stderr, "batonpass-clone: failed writing stdout: errno=%d (%s)\n", errno, strerror(errno));
    rc = 1;
  }

  membuf_free(&out);
  membuf_free(&err);
  free(io_buf);
  return rc;
}

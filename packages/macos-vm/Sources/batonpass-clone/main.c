/*
 * batonpass-clone — Minimal APFS copy-on-write snapshot helper using POSIX clonefile(2).
 *
 * Usage: batonpass-clone <src> <dst>
 * - Calls clonefile(src, dst, CLONE_NOFOLLOW) preserving permissions, xattrs, and internal symlinks.
 * - Fails closed if src does not exist, src is a top-level symlink, or dst already exists.
 * - Returns 0 on success; prints structured error + errno to stderr and returns non-zero on failure.
 */

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/stat.h>

int main(int argc, char *argv[]) {
  if (argc != 3) {
    fprintf(stderr, "Usage: %s <src> <dst>\n", argc > 0 ? argv[0] : "batonpass-clone");
    return 2;
  }

  const char *src = argv[1];
  const char *dst = argv[2];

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
    fprintf(stderr, "batonpass-clone: clonefile failed (src=\"%s\", dst=\"%s\"): errno=%d (%s)\n", src, dst, err, strerror(err));
    return 1;
  }

  return 0;
}

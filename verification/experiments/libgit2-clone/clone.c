#include <git2.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int create_single_branch_remote(
  git_remote **out,
  git_repository *repository,
  const char *name,
  const char *url,
  void *payload
) {
  const char *branch = (const char *)payload;
  char refspec[512];
  int written = snprintf(
    refspec,
    sizeof(refspec),
    "+refs/heads/%s:refs/remotes/%s/%s",
    branch,
    name,
    branch
  );
  if (written < 0 || (size_t)written >= sizeof(refspec)) return -1;
  return git_remote_create_with_fetchspec(out, repository, name, url, refspec);
}

static int report_error(const char *action, int error) {
  const git_error *details = git_error_last();
  fprintf(stderr, "%s failed (%d): %s\n", action, error, details ? details->message : "unknown error");
  return 1;
}

int main(int argc, char **argv) {
  git_repository *repository = NULL;
  git_reference *head = NULL;
  git_clone_options options;
  char revision[GIT_OID_MAX_HEXSIZE + 1];
  int major = 0;
  int minor = 0;
  int revision_number = 0;
  int error;

  if (argc != 4) {
    fprintf(stderr, "usage: libgit2-clone <https-url> <destination> <branch>\n");
    return 2;
  }
  if (strlen(argv[3]) > 200) {
    fprintf(stderr, "branch is too long\n");
    return 2;
  }

  error = git_libgit2_init();
  if (error < 0) return report_error("libgit2 initialization", error);
  error = git_clone_options_init(&options, GIT_CLONE_OPTIONS_VERSION);
  if (error != 0) {
    report_error("clone options initialization", error);
    git_libgit2_shutdown();
    return 1;
  }
  git_libgit2_version(&major, &minor, &revision_number);
  fprintf(stderr, "libgit2Version=%d.%d.%d\n", major, minor, revision_number);

#define SET_OPTION(option, ...) \
  do { \
    error = git_libgit2_opts(option, __VA_ARGS__); \
    if (error != 0) { \
      report_error(#option, error); \
      git_libgit2_shutdown(); \
      return 1; \
    } \
  } while (0)

  if (getenv("LIBGIT2_LOW_MEMORY") && strcmp(getenv("LIBGIT2_LOW_MEMORY"), "true") == 0) {
    fprintf(stderr, "lowMemory=true\n");
    SET_OPTION(GIT_OPT_ENABLE_CACHING, 0);
    SET_OPTION(GIT_OPT_SET_CACHE_MAX_SIZE, (ssize_t)0);
    SET_OPTION(GIT_OPT_SET_MWINDOW_SIZE, (size_t)(32 * 1024));
    SET_OPTION(GIT_OPT_SET_MWINDOW_MAPPED_LIMIT, (size_t)(8 * 1024 * 1024));
    SET_OPTION(GIT_OPT_SET_MWINDOW_FILE_LIMIT, (size_t)8);
    SET_OPTION(GIT_OPT_SET_PACK_MAX_OBJECTS, (size_t)1000000);
    SET_OPTION(GIT_OPT_SET_PACK_MAX_OBJECT_SIZE, (size_t)(64 * 1024 * 1024));
  }

#undef SET_OPTION

  options.fetch_opts.depth = 1;
  options.fetch_opts.download_tags = GIT_REMOTE_DOWNLOAD_TAGS_NONE;
  options.checkout_opts.checkout_strategy = GIT_CHECKOUT_SAFE;
  options.checkout_branch = argv[3];
  options.remote_cb = create_single_branch_remote;
  options.remote_cb_payload = argv[3];

  error = git_clone(&repository, argv[1], argv[2], &options);
  if (error != 0) {
    report_error("shallow clone", error);
    git_libgit2_shutdown();
    return 1;
  }

  error = git_repository_head(&head, repository);
  if (error != 0) {
    report_error("HEAD resolution", error);
    git_repository_free(repository);
    git_libgit2_shutdown();
    return 1;
  }

  if (!git_repository_is_shallow(repository)) {
    fprintf(stderr, "repository is not shallow\n");
    git_reference_free(head);
    git_repository_free(repository);
    git_libgit2_shutdown();
    return 1;
  }

  git_oid_tostr(revision, sizeof(revision), git_reference_target(head));
  printf("revision=%s\nshallow=1\n", revision);
  git_reference_free(head);
  git_repository_free(repository);
  git_libgit2_shutdown();
  return 0;
}

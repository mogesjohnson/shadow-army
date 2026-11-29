/*
 * sa-contain: Shadow Army's macOS containment helper, part 1 (spec v2: PO-11,
 * PO-14 step 3, PO-17, PO-18). Security code: review every change against
 * PO-17's and PO-18's lists.
 *
 * It uses only the system's C library. It opens no network connection,
 * creates and writes no file, starts no program and signals no process.
 * The guardian, its connection to the post office and the audit-token
 * signals come in part 2 (M1b-18b); until then `guard` is refused like any
 * unknown operation.
 *
 * What it rests on (PO-18): the libproc calls and the coalition and
 * unique-id flavours are interfaces Apple doesn't publish. The helper looks
 * each call up when it runs (dlsym), never when it is built, declares the
 * structures itself, and checks that the kernel returns exactly the size it
 * expects for every structure it reads. A missing call or a size that
 * differs fails the operation, and the check (PO-14) with it.
 *
 * Operations (the first argument). Any other is refused and nothing is done.
 *
 *   sa-contain check
 *       Finds every call it looks up and reads its own coalition, unique id
 *       and status, each read checked for size (PO-14 step 3). Part 2 adds
 *       the signal through its own audit token.
 *
 *   sa-contain info <pid> [<uniqueid>]
 *       Reads a process's identity (PO-11: its pid and unique id), pid
 *       version, coalition, start time (PO-1) and status. The coalition and
 *       status reads are bound to the unique id the first read found, so all
 *       of it describes one process. With <uniqueid> the first read is bound
 *       too, and a process with another unique id is "gone".
 *
 *   sa-contain members <coalition>
 *       Lists the living members of one coalition, each with its pid and
 *       unique id (PO-11), from all pids and a read of each one's coalition
 *       bound to its unique id. A pid that exits meanwhile is left out; one
 *       it isn't allowed to read is counted in "unreadable".
 *
 * Fd 3 is the pipe to the post office: a connected Unix stream socket
 * (Node.js's `pipe` stdio entry is one). If fd 3 is anything else the
 * helper exits 2 at once and writes nothing (PO-17). It writes one JSON line
 * per result on it, never on fds 0-2. Ids above 2^53 don't fit a JSON
 * number that Node.js reads exactly, so unique ids and coalition ids are
 * decimal strings.
 *
 * Reports (one line each):
 *   {"op":"check","ok":true,"pid":P,"uniqueid":"U","idversion":V,"coalition":"C"}
 *   {"op":"info","ok":true,"pid":P,"uniqueid":"U","idversion":V,"coalition":"C",
 *    "start_sec":S,"start_usec":US,"status":T}     (T is pbi_status: 5 is a zombie)
 *   {"op":"info","ok":true,"result":"gone"}
 *   {"op":"members","ok":true,"coalition":"C","members":[[P,"U"],...],"unreadable":N}
 *   {"op":"<op>","ok":false,"step":"lookup","name":"<call>"}
 *   {"op":"<op>","ok":false,"step":"size","flavor":F,"got":N,"want":M}
 *   {"op":"<op>","ok":false,"step":"<step>","errno":E}
 *   {"ok":false,"reason":"unknown operation"}
 *
 * Exit status: 0 when the operation finished, 1 on an error, 2 when the
 * operation was refused.
 */
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#include <sys/proc_info.h>
#else
#define _GNU_SOURCE /* RTLD_DEFAULT; lets the source be compile-checked off macOS */
#endif
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#define REPORT_FD 3

/* ---- the private interfaces (PO-18), declared here, checked at run time ---- */

/* Flavours of proc_pidinfo: PROC_PIDTBSDINFO is in <sys/proc_info.h>; the
 * other two are in xnu's bsd/sys/proc_info_private.h. */
#define SA_PIDTBSDINFO 3
#define SA_PIDUNIQIDENTIFIERINFO 17
#define SA_PIDCOALITIONINFO 20
#define SA_CALL_PIDINFO 2         /* PROC_INFO_CALL_PIDINFO */
#define SA_COMPARE_UNIQUEID 0x2   /* PIF_COMPARE_UNIQUEID */
#define SA_COALITION_RESOURCE 0   /* COALITION_TYPE_RESOURCE */

struct sa_bsdinfo { /* struct proc_bsdinfo, 136 bytes */
  uint32_t flags, status, xstatus, pid, ppid;
  uint32_t uid, gid, ruid, rgid, svuid, svgid, rfu_1;
  char comm[16];
  char name[32];
  uint32_t nfiles, pgid, pjobc, tdev, tpgid;
  int32_t nice;
  uint64_t start_tvsec, start_tvusec;
};

struct sa_uniqinfo { /* struct proc_uniqidentifierinfo, 56 bytes */
  uint8_t uuid[16];
  uint64_t uniqueid;
  uint64_t puniqueid;
  int32_t idversion;
  int32_t orig_ppidversion;
  uint64_t reserve2, reserve3;
};

struct sa_coalinfo { /* struct proc_pidcoalitioninfo, 40 bytes */
  uint64_t coalition_id[2]; /* COALITION_NUM_TYPES: resource, jetsam */
  uint64_t reserved1, reserved2, reserved3;
};

#ifdef __APPLE__
_Static_assert(sizeof(struct sa_bsdinfo) == sizeof(struct proc_bsdinfo), "proc_bsdinfo");
#endif
_Static_assert(sizeof(struct sa_bsdinfo) == 136, "proc_bsdinfo is 136 bytes");
_Static_assert(sizeof(struct sa_uniqinfo) == 56, "proc_uniqidentifierinfo is 56 bytes");
_Static_assert(sizeof(struct sa_coalinfo) == 40, "proc_pidcoalitioninfo is 40 bytes");

typedef int (*pidinfo_fn)(int pid, int flavor, uint64_t arg, void *buffer, int size);
typedef int (*listallpids_fn)(void *buffer, int size);
typedef int (*signal_token_fn)(void *token, int sig);
typedef int (*extended_id_fn)(int32_t callnum, int32_t pid, uint32_t flavor, uint32_t flags,
                              uint64_t ext_id, uint64_t arg, uint64_t buffer, int32_t size);

static pidinfo_fn sa_pidinfo;
static listallpids_fn sa_listallpids;
static signal_token_fn sa_signal_token; /* used by part 2; looked up now so the check covers it */
static extended_id_fn sa_extended_id;

/* ---- reports ---- */

static int report_failed = 0;

static void write_all(const char *text, size_t len) {
  while (len > 0 && !report_failed) {
    ssize_t n = write(REPORT_FD, text, len);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) { report_failed = 1; return; }
    text += n;
    len -= (size_t)n;
  }
}

static void reportf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void reportf(const char *fmt, ...) {
  char line[512];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(line, sizeof line - 1, fmt, ap);
  va_end(ap);
  if (n < 0 || (size_t)n >= sizeof line - 1) { report_failed = 1; return; }
  line[n] = '\n';
  write_all(line, (size_t)n + 1);
}

static void fail(const char *op, const char *step, int err) {
  reportf("{\"op\":\"%s\",\"ok\":false,\"step\":\"%s\",\"errno\":%d}", op, step, err);
}

/* ---- lookups and reads ---- */

static int lookup(const char *op) {
  static const char *names[] = {"proc_pidinfo", "proc_listallpids", "proc_signal_with_audittoken",
                                "__proc_info_extended_id"};
  void *found[4];
  for (int i = 0; i < 4; i++) {
    found[i] = dlsym(RTLD_DEFAULT, names[i]);
    if (!found[i]) {
      reportf("{\"op\":\"%s\",\"ok\":false,\"step\":\"lookup\",\"name\":\"%s\"}", op, names[i]);
      return -1;
    }
  }
  sa_pidinfo = (pidinfo_fn)found[0];
  sa_listallpids = (listallpids_fn)found[1];
  sa_signal_token = (signal_token_fn)found[2];
  sa_extended_id = (extended_id_fn)found[3];
  return 0;
}

/* One read of `flavor` into `buf`. With `uniqueid` non-zero the kernel reads
 * only the process that has that unique id, and answers ESRCH for any other
 * (PO-18: a reused pid never matches). Returns 0, an errno, or -1 after
 * reporting a size that differs. */
static int read_flavor(const char *op, int pid, int flavor, uint64_t uniqueid, void *buf, int want) {
  memset(buf, 0, (size_t)want);
  errno = 0;
  int got = uniqueid
    ? sa_extended_id(SA_CALL_PIDINFO, pid, (uint32_t)flavor, SA_COMPARE_UNIQUEID, uniqueid, 0,
                     (uint64_t)(uintptr_t)buf, want)
    : sa_pidinfo(pid, flavor, 0, buf, want);
  if (got < 0) return errno ? errno : EIO;
  if (got == 0) return errno ? errno : EIO; /* libproc answers 0 on a failure, with errno set */
  if (got != want) {
    reportf("{\"op\":\"%s\",\"ok\":false,\"step\":\"size\",\"flavor\":%d,\"got\":%d,\"want\":%d}",
            op, flavor, got, want);
    return -1;
  }
  return 0;
}

struct ident {
  struct sa_uniqinfo uniq;
  struct sa_coalinfo coal;
  struct sa_bsdinfo bsd;
};

/* Reads a process's unique id, then its coalition and BSD info bound to that
 * unique id, so all three describe one process. `bind` non-zero binds the
 * first read too. */
static int read_ident(const char *op, int pid, uint64_t bind, struct ident *out) {
  int err = read_flavor(op, pid, SA_PIDUNIQIDENTIFIERINFO, bind, &out->uniq, (int)sizeof out->uniq);
  if (err) return err;
  if (out->uniq.uniqueid == 0 || (bind && out->uniq.uniqueid != bind)) return ESRCH;
  err = read_flavor(op, pid, SA_PIDCOALITIONINFO, out->uniq.uniqueid, &out->coal, (int)sizeof out->coal);
  if (err) return err;
  err = read_flavor(op, pid, SA_PIDTBSDINFO, out->uniq.uniqueid, &out->bsd, (int)sizeof out->bsd);
  if (err) return err;
  return out->bsd.pid == (uint32_t)pid ? 0 : ESRCH;
}

/* ---- operations ---- */

static int op_check(void) {
  if (lookup("check") != 0) return 1;
  struct ident self;
  int err = read_ident("check", (int)getpid(), 0, &self);
  if (err > 0) fail("check", "read-self", err);
  if (err) return 1;
  if (self.coal.coalition_id[SA_COALITION_RESOURCE] == 0) { fail("check", "no-coalition", 0); return 1; }
  reportf("{\"op\":\"check\",\"ok\":true,\"pid\":%d,\"uniqueid\":\"%llu\",\"idversion\":%d,"
          "\"coalition\":\"%llu\"}",
          (int)getpid(), (unsigned long long)self.uniq.uniqueid, (int)self.uniq.idversion,
          (unsigned long long)self.coal.coalition_id[SA_COALITION_RESOURCE]);
  return 0;
}

/* Strict decimal: digits only, no sign, no leading zero, not zero, in range. */
static int parse_u64(const char *text, uint64_t max, uint64_t *out) {
  if (!text[0] || text[0] == '0' || strlen(text) > 20) return 0;
  for (const char *c = text; *c; c++) if (*c < '0' || *c > '9') return 0;
  errno = 0;
  unsigned long long v = strtoull(text, NULL, 10);
  if (errno || v > max) return 0;
  *out = (uint64_t)v;
  return 1;
}

static int arg_pid = 0;        /* info's pid */
static uint64_t arg_id = 0;    /* info's unique id (0: unbound), or members' coalition */

static int parse_args(int argc, char **argv) {
  uint64_t v = 0;
  if (strcmp(argv[1], "members") == 0) return parse_u64(argv[2], UINT64_MAX, &arg_id);
  if (!parse_u64(argv[2], INT32_MAX, &v)) return 0;
  arg_pid = (int)v;
  return argc == 3 || parse_u64(argv[3], UINT64_MAX, &arg_id);
}

static int op_info(void) {
  if (lookup("info") != 0) return 1;
  struct ident p;
  int err = read_ident("info", arg_pid, arg_id, &p);
  if (err == ESRCH) { reportf("{\"op\":\"info\",\"ok\":true,\"result\":\"gone\"}"); return 0; }
  if (err > 0) fail("info", "read", err);
  if (err) return 1;
  reportf("{\"op\":\"info\",\"ok\":true,\"pid\":%d,\"uniqueid\":\"%llu\",\"idversion\":%d,"
          "\"coalition\":\"%llu\",\"start_sec\":%llu,\"start_usec\":%llu,\"status\":%u}",
          arg_pid, (unsigned long long)p.uniq.uniqueid, (int)p.uniq.idversion,
          (unsigned long long)p.coal.coalition_id[SA_COALITION_RESOURCE],
          (unsigned long long)p.bsd.start_tvsec, (unsigned long long)p.bsd.start_tvusec,
          (unsigned)p.bsd.status);
  return 0;
}

/* Every pid on the system, in a buffer that grows until the list fits. */
static int *all_pids(int *count) {
  int *pids = NULL;
  for (int cap = 4096; cap <= (1 << 22); cap *= 2) {
    int *grown = realloc(pids, (size_t)cap * sizeof *pids);
    if (!grown) { free(pids); fail("members", "alloc", ENOMEM); return NULL; }
    pids = grown;
    errno = 0;
    int n = sa_listallpids(pids, cap * (int)sizeof *pids);
    if (n <= 0) { int err = errno ? errno : EIO; /* libproc answers 0 on a failure */ free(pids); fail("members", "listallpids", err); return NULL; }
    if (n < cap) { *count = n; return pids; }
  }
  free(pids);
  fail("members", "listallpids", E2BIG);
  return NULL;
}

static int op_members(void) {
  if (lookup("members") != 0) return 1;
  int count = 0, unreadable = 0;
  int *pids = all_pids(&count);
  if (!pids) return 1;
  size_t cap = (size_t)count * 40 + 160, used = 0;
  char *line = malloc(cap);
  if (!line) { free(pids); fail("members", "alloc", ENOMEM); return 1; }
  used += (size_t)snprintf(line, cap, "{\"op\":\"members\",\"ok\":true,\"coalition\":\"%llu\",\"members\":[",
                           (unsigned long long)arg_id);
  int listed = 0, rc = 0;
  for (int i = 0; i < count && rc == 0; i++) {
    if (pids[i] <= 0) continue; /* the kernel's own task is in no job's coalition */
    struct sa_uniqinfo uniq;
    struct sa_coalinfo coal;
    int err = read_flavor("members", pids[i], SA_PIDUNIQIDENTIFIERINFO, 0, &uniq, (int)sizeof uniq);
    if (!err && uniq.uniqueid == 0) err = ESRCH;
    if (!err) err = read_flavor("members", pids[i], SA_PIDCOALITIONINFO, uniq.uniqueid, &coal, (int)sizeof coal);
    if (err == -1) { rc = 1; break; } /* a size that differs: reported */
    if (err == ESRCH) continue;       /* exited meanwhile */
    if (err == EPERM || err == EACCES) { unreadable++; continue; }
    if (err) { fail("members", "read", err); rc = 1; break; } /* never hide a layout change */
    if (coal.coalition_id[SA_COALITION_RESOURCE] != arg_id) continue;
    used += (size_t)snprintf(line + used, cap - used, "%s[%d,\"%llu\"]", listed++ ? "," : "", pids[i],
                             (unsigned long long)uniq.uniqueid);
  }
  if (rc == 0) {
    used += (size_t)snprintf(line + used, cap - used, "],\"unreadable\":%d}\n", unreadable);
    write_all(line, used);
  }
  free(line);
  free(pids);
  return rc;
}

/* PO-17: fd 3 must be a connected Unix stream socket, never a file, a pipe
 * or a network socket. Checked before anything is written. */
static int transport_ok(void) {
  struct stat st;
  int type = 0;
  socklen_t len = sizeof type;
  if (fstat(REPORT_FD, &st) != 0 || !S_ISSOCK(st.st_mode)) return 0;
  if (getsockopt(REPORT_FD, SOL_SOCKET, SO_TYPE, &type, &len) != 0 || type != SOCK_STREAM) return 0;
  struct sockaddr_storage addr;
  len = sizeof addr;
  if (getsockname(REPORT_FD, (struct sockaddr *)&addr, &len) != 0 || addr.ss_family != AF_UNIX) return 0;
  len = sizeof addr;
  if (getpeername(REPORT_FD, (struct sockaddr *)&addr, &len) != 0) return 0;
  return 1;
}

int main(int argc, char **argv) {
  if (!transport_ok()) return 2;
  /* A gone post office is a failed write, not a signal. On the socket, so
   * nothing a later exec starts inherits an ignored SIGPIPE (PO-9). */
#ifdef SO_NOSIGPIPE
  int on = 1;
  if (setsockopt(REPORT_FD, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on) != 0) return 2;
#else
  signal(SIGPIPE, SIG_IGN); /* compile checks off macOS only */
#endif
  int rc;
  if (argc == 2 && strcmp(argv[1], "check") == 0) {
    rc = op_check();
  } else if ((argc == 3 || argc == 4) && strcmp(argv[1], "info") == 0 && parse_args(argc, argv)) {
    rc = op_info();
  } else if (argc == 3 && strcmp(argv[1], "members") == 0 && parse_args(argc, argv)) {
    rc = op_members();
  } else {
    /* `guard` too, until part 2; and a known operation with wrong arguments. */
    reportf("{\"ok\":false,\"reason\":\"unknown operation\"}");
    rc = 2;
  }
  if (rc == 0 && report_failed) rc = 1; /* a result that didn't reach the post office */
  return rc;
}

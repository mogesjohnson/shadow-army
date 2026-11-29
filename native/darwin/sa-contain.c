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

int main(void) {
  if (!transport_ok()) return 2;
  signal(SIGPIPE, SIG_IGN); /* a gone post office is a failed write, not a signal */
  /* Every operation is refused until the ones above are added. */
  reportf("{\"ok\":false,\"reason\":\"unknown operation\"}");
  return 2;
}

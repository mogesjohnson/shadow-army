#!/usr/bin/env node
// PO-17 (Linux): traces the shipped containment helper's own system calls and fails on any call
// outside an allowlist, on any file opened for writing, and on a setuid or setgid bit. It also
// checks that an unknown operation is refused (exit 2) with no other effect.
// Usage: node scripts/check-helper-syscalls.mjs [<helper>]   (default: the checkout's own build)
// Not tested: it needs Linux and `strace`; elsewhere it prints why and exits 0 (D-34).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LINUX_DIRS } from "./build-native.mjs";

// What the helper may call (PO-17, Linux): the C library's start-up on a static executable; read
// and report (read, write, send, poll); signalfd for its signals; /proc and the socket checks;
// fork, wait and the CLI's exec; the pidfd calls and kill for ending the tree; subreaper and
// session set-up. No socket creation, connect, bind, listen, unlink, rename, chmod or ptrace.
export const ALLOWED_SYSCALLS = new Set([
  "execve", "brk", "arch_prctl", "set_tid_address", "set_robust_list", "rseq", "prlimit64",
  "readlink", "readlinkat", "getrandom", "mprotect", "mmap", "munmap",
  "read", "write", "close", "open", "openat", "getdents64", "fstat", "newfstatat", "fstatfs",
  "statfs", "fcntl", "getsockopt", "getpeername", "waitid", "getsid", "uname", "poll", "ppoll", "signalfd4", "rt_sigprocmask",
  "rt_sigaction", "rt_sigreturn", "prctl", "clone", "clone3", "fork", "vfork", "wait4",
  "kill", "pidfd_open", "pidfd_send_signal", "setsid", "setpgid", "getpid", "getppid",
  "getpgid", "clock_gettime", "pipe2", "sendto", "exit", "exit_group",
]);

const WRITE_FLAGS = /\bO_(WRONLY|RDWR|CREAT|TRUNC|APPEND|TMPFILE)\b/;

/** One strace line (`strace -f -o`) as { pid, name, text }, or undefined for signals and exits. */
export function parseLine(line) {
  const m = /^(?:\[pid\s+)?(\d+)\]?\s+(?:<\.\.\. (\w+) resumed>.*|(\w+)\()/.exec(line);
  if (!m) return undefined;
  return { pid: Number(m[1]), name: m[2] ?? m[3], text: line, resumed: m[2] !== undefined };
}

/**
 * The calls the helper itself made: the first pid's, and each forked child's up to its own
 * successful execve of the CLI (after that the calls are the CLI's, not the helper's).
 */
export function helperCalls(trace) {
  const calls = [];
  const execed = new Set();
  let root;
  let rootExecs = 0;
  for (const line of trace.split("\n")) {
    const call = parseLine(line);
    if (call?.resumed && call.name === "execve" && /= 0$/.test(line) && call.pid !== root) execed.add(call.pid);
    if (!call || call.resumed) continue;
    root ??= call.pid;
    if (execed.has(call.pid)) continue;
    if (call.name === "execve") {
      if (call.pid === root && rootExecs++ === 0) continue; // the helper's own start
      if (/= 0$/.test(line)) execed.add(call.pid);
    }
    calls.push(call);
  }
  return calls;
}

/** Problems with a trace: calls outside the allowlist, and files opened for writing. */
export function traceProblems(trace) {
  const found = new Set();
  for (const { name, text } of helperCalls(trace)) {
    if (!ALLOWED_SYSCALLS.has(name)) found.add(`system call outside the allowlist: ${name}`);
    else if ((name === "open" || name === "openat") && WRITE_FLAGS.test(text)) {
      found.add(`file opened for writing: ${text.replace(/^\[pid\s+\d+\]\s*|^\d+\s+/, "").slice(0, 100)}`);
    }
  }
  return [...found];
}

/** Why a file mode is not allowed (no setuid or setgid bit, PO-17), or undefined. */
export function modeProblem(mode) {
  return mode & 0o6000 ? `has a setuid or setgid bit (mode ${(mode & 0o7777).toString(8)})` : undefined;
}

/** Runs `helper args` under strace with a Unix socket on fd 3; `script` answers its report lines. */
function traceRun(helper, args, trace, script) {
  return new Promise((resolve) => {
    const child = spawn("strace", ["-f", "-qq", "-o", trace, "--", helper, ...args], {
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    const sock = child.stdio[3];
    const lines = [];
    let rest = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      rest += chunk;
      for (let nl; (nl = rest.indexOf("\n")) >= 0; rest = rest.slice(nl + 1)) {
        const line = rest.slice(0, nl);
        lines.push(line);
        const reply = script?.(line);
        if (reply) sock.write(reply);
      }
    });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, lines }); });
  });
}

/** The trace scenarios: each is [name, args, script, expected exit code]. */
const SCENARIOS = [
  ["check", ["check"], undefined, 0],
  ["unknown operation", ["bogus"], undefined, 2],
  ["end of a missing process", ["end", "4194000", "1"], undefined, 0],
  ["guard, start and kill", ["guard", "/bin/true"], (line) =>
    line.includes('"ready"') ? "start\n" : line.includes('"exit"') ? "kill\n" : undefined, 0],
];

/** Runs every scenario against `helper`; returns the problems found. */
export async function checkHelper(helper) {
  const problems = [];
  const mode = modeProblem(statSync(helper).mode);
  if (mode) problems.push(`${helper} ${mode}`);
  const dir = mkdtempSync(join(tmpdir(), "sa-syscalls-"));
  try {
    for (const [name, args, script, want] of SCENARIOS) {
      const trace = join(dir, "trace");
      const { code, lines } = await traceRun(helper, args, trace, script);
      for (const p of traceProblems(readFileSync(trace, "utf8"))) problems.push(`${name}: ${p}`);
      if (code !== want) problems.push(`${name}: exit ${code}, wanted ${want}`);
      if (name === "guard, start and kill" && !/execve\("\/bin\/true"/.test(readFileSync(trace, "utf8"))) {
        problems.push(`${name}: the CLI was not exec'd`);
      }
      if (name === "unknown operation" && !lines.some((l) => l.includes("unknown operation"))) {
        problems.push("unknown operation: no refusal reported");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return problems;
}

async function main() {
  if (process.platform !== "linux" || spawnSync("strace", ["-V"], { stdio: "ignore" }).status !== 0) {
    console.log("check-helper-syscalls: not run (needs Linux and strace)");
    return 0;
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const helper = process.argv[2] ?? join(root, "native", LINUX_DIRS[process.arch] ?? "linux-x64", "sa-contain");
  const problems = await checkHelper(helper);
  for (const p of problems) console.error(`check-helper-syscalls: ${p}`);
  if (problems.length === 0) console.log("check-helper-syscalls: ok");
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main();

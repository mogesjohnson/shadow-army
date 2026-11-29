// PO-17 (Linux): the parser, the allowlist and the mode check, on fixture strace text.
// Not tested: the live trace of a built helper needs Linux and strace (D-34); the script's own
// run checks it and is `not_run` where strace is missing.
import { describe, expect, it } from "vitest";
import { ALLOWED_SYSCALLS, helperCalls, modeProblem, parseLine, traceProblems } from "./check-helper-syscalls.mjs";

const start = [
  '100 execve("/x/sa-contain", ["sa-contain", "check"], 0x7ffd /* 20 vars */) = 0',
  "100 brk(NULL) = 0x1000",
  "100 arch_prctl(ARCH_SET_FS, 0x2000) = 0",
  '100 prctl(PR_SET_CHILD_SUBREAPER, 1) = 0',
].join("\n");

describe("parseLine", () => {
  it("reads a call, a resumed call and a prefixed call", () => {
    expect(parseLine("7 read(3, ..., 10) = 4")).toMatchObject({ pid: 7, name: "read", resumed: false });
    expect(parseLine("[pid 8] poll([{fd=3}], 1, -1 <unfinished ...>")).toMatchObject({ pid: 8, name: "poll" });
    expect(parseLine("8 <... poll resumed>) = 1")).toMatchObject({ pid: 8, name: "poll", resumed: true });
  });
  it("skips signals and exits", () => {
    expect(parseLine("7 --- SIGCHLD {si_signo=SIGCHLD} ---")).toBeUndefined();
    expect(parseLine("7 +++ exited with 0 +++")).toBeUndefined();
    expect(parseLine("")).toBeUndefined();
  });
});

describe("helperCalls", () => {
  it("drops the helper's own start but keeps its other execve", () => {
    const names = helperCalls(`${start}\n100 execve("/bin/sh", [], 0) = 0`).map((c) => c.name);
    expect(names).toEqual(["brk", "arch_prctl", "prctl", "execve"]);
  });
  it("drops a forked child's calls after its successful exec of the CLI", () => {
    const trace = `${start}\n101 setsid() = 101\n101 execve("/bin/true", ["true"], 0) = 0\n101 socket(AF_INET, SOCK_STREAM, 0) = 5`;
    expect(helperCalls(trace).map((c) => c.name)).toContain("setsid");
    expect(helperCalls(trace).some((c) => c.name === "socket")).toBe(false);
  });
  it("drops a child's calls after an exec that strace split across lines", () => {
    const trace = `${start}\n101 execve("/bin/true", ["true"], 0 <unfinished ...>\n101 <... execve resumed>) = 0\n101 access("/etc/ld.so.preload", R_OK) = -1`;
    expect(helperCalls(trace).some((c) => c.name === "access")).toBe(false);
  });
  it("keeps a child's calls after a failed exec", () => {
    const trace = `${start}\n101 execve("/nope", ["x"], 0) = -1 ENOENT (No such file)\n101 socket(AF_INET, SOCK_STREAM, 0) = 5`;
    expect(helperCalls(trace).some((c) => c.name === "socket")).toBe(true);
  });
});

describe("traceProblems", () => {
  it("passes a trace of allowed calls", () => {
    const ok = `${start}\n100 openat(AT_FDCWD, "/proc", O_RDONLY|O_DIRECTORY|O_CLOEXEC) = 4\n100 pidfd_open(5, 0) = 6\n100 exit_group(0) = ?`;
    expect(traceProblems(ok)).toEqual([]);
  });
  it.each(["socket", "connect", "bind", "listen", "unlink", "rename", "chmod", "ptrace", "setuid", "mount"])(
    "fails %s",
    (name) => {
      expect(traceProblems(`${start}\n100 ${name}(1, 2) = 0`)).toEqual([`system call outside the allowlist: ${name}`]);
    },
  );
  it("fails a file opened for writing or creating, once however often it happens", () => {
    for (const flags of ["O_WRONLY", "O_RDWR|O_CLOEXEC", "O_RDONLY|O_CREAT", "O_RDONLY|O_TRUNC"]) {
      const problems = traceProblems(`${start}\n100 openat(AT_FDCWD, "/tmp/f", ${flags}, 0600) = 4`);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^file opened for writing: /);
    }
    const twice = `${start}\n100 open("/a", O_WRONLY) = 4\n100 open("/a", O_WRONLY) = 4`;
    expect(traceProblems(twice)).toHaveLength(1);
  });
  it("allows reading files", () => {
    expect(traceProblems(`${start}\n100 openat(4, "stat", O_RDONLY|O_CLOEXEC) = 5`)).toEqual([]);
  });
});

describe("modeProblem", () => {
  it("fails a setuid or setgid bit", () => {
    expect(modeProblem(0o104755)).toMatch(/setuid or setgid/);
    expect(modeProblem(0o102755)).toMatch(/setuid or setgid/);
  });
  it("passes an ordinary executable", () => {
    expect(modeProblem(0o100755)).toBeUndefined();
  });
});

describe("ALLOWED_SYSCALLS", () => {
  it("has the calls the helper makes on every run", () => {
    for (const name of ["getpeername", "waitid", "getsockopt", "pidfd_send_signal"]) expect(ALLOWED_SYSCALLS.has(name)).toBe(true);
  });
  it("has no call that opens a network connection, changes a file or its rights, or traces", () => {
    for (const name of ["socket", "connect", "bind", "listen", "accept", "unlink", "rename", "chmod", "setuid", "ptrace"]) {
      expect(ALLOWED_SYSCALLS.has(name)).toBe(false);
    }
  });
});

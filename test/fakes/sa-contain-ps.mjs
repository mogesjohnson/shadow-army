// Fake of the Windows script's other operations (PO-19): reads one JSON request line, answers in JSON lines.
// SA_FAKE_MODE changes what it does: ok (default), bad-json, crash, hang, short, error, watch-gone, watch-reused,
// watch-nostart, watch-exit-early. In ok mode `watch` reports started, then ended once SA_FAKE_END_MS passes
// or its standard input closes. Never touches the system.
import { createInterface } from "node:readline";

const mode = process.env.SA_FAKE_MODE ?? "ok";
const out = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
const lines = createInterface({ input: process.stdin });

lines.once("line", (text) => {
  const request = JSON.parse(text);
  if (mode === "crash") { process.stderr.write("boom\n"); process.exit(3); }
  if (mode === "hang") { setInterval(() => {}, 1 << 30); return; }
  if (mode === "bad-json") { out("not json"); return; }
  if (mode === "error") { out({ error: "access denied" }); return; }
  switch (request.op) {
    case "dacl": out({ process: true, threads: 4 }); break;
    case "folders": {
      const folders = mode === "short" ? request.folders.slice(1) : request.folders;
      for (const folder of folders) out({ path: folder.path, ownedByUser: !folder.path.includes("other"), reparsePoint: folder.path.includes("link"), created: folder.create, narrowed: folder.path.includes("wide") });
      break;
    }
    case "process": for (const pid of request.pids) out({ pid, created: pid === 999999 ? null : `ct-${pid}` }); break;
    case "watch": {
      if (mode === "watch-nostart") process.exit(0);
      if (mode === "watch-gone") { out({ event: "gone" }); return; }
      out({ event: "started", created: mode === "watch-reused" ? "other-time" : `ct-${request.pid}` });
      if (mode === "watch-exit-early") process.exit(0);
      const end = () => { out({ event: "ended" }); process.exit(0); };
      if (process.env.SA_FAKE_END_MS) setTimeout(end, Number(process.env.SA_FAKE_END_MS));
      process.stdin.on("close", () => process.exit(0));
      break;
    }
    default: out({ error: `unknown operation ${request.op}` });
  }
});

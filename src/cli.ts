#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { registerLiveCommand } from "./v2/cli.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const program = new Command();

program
  .name("sa")
  .description("Shadow Army: command other AI CLIs as an army with isolated context")
  .version(pkg.version)
  .configureHelp({ showGlobalOptions: true })
  .option("--plain", "accepted for compatibility; has no effect, output is always plain text");

registerLiveCommand(program);

await program.parseAsync(process.argv);

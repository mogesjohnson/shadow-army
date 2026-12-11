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
  .option("--plain", "plain text output, no banner art or live screens (automatic when not a TTY)");

registerLiveCommand(program);

await program.parseAsync(process.argv);

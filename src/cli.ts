#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { closestName } from "./core/closest.js";
import { plainBanner } from "./ui/art.js";
import { ConfigError } from "./core/config.js";
import { DelegateError } from "./core/delegate.js";
import { loadRoster, RosterError, type Roster } from "./core/roster.js";
import { checkArmy, renderArmy } from "./core/army.js";
import { registerVaultCommands } from "./vault/cli.js";
import { registerWorkspaceCommands } from "./workspace/cli.js";
import { registerLiveCommand } from "./v2/cli.js";

/** Load config + delegate; a bad file is a clean one-screen error, not a stack trace. */
function rosterOrExit(): Roster | undefined {
  try {
    return loadRoster();
  } catch (e) {
    if (e instanceof ConfigError || e instanceof DelegateError || e instanceof RosterError) {
      console.error(`error: ${e.message}`);
      process.exitCode = 2;
      return undefined;
    }
    throw e;
  }
}

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const program = new Command();

program
  .name("sa")
  .description("Shadow Army: command other AI CLIs as an army with isolated context")
  .version(pkg.version)
  .configureHelp({ showGlobalOptions: true })
  .option("--plain", "plain text output, no banner art or live screens (automatic when not a TTY)")
  // The banner is the root command's action, so commander would report a mistyped command as
  // "too many arguments". Accept the extra word here and report it as the unknown command it is.
  .allowExcessArguments(true)
  .action((_opts: { plain?: boolean }, cmd: Command) => {
    if (cmd.args.length) {
      const hint = closestName(cmd.args[0]!, cmd.commands.map((c) => c.name()));
      cmd.error(`error: unknown command '${cmd.args[0]}'${hint ? ` (Did you mean ${hint}?)` : ""}\nRun "sa --help" to see the commands.`);
    }
    console.log(plainBanner(pkg.version));
  });

program
  .command("army")
  .description("detect each soldier's CLI, show its version, and verify its configured model")
  .option("--json", "machine-readable output")
  .action(async (opts: { json?: boolean }) => {
    const roster = rosterOrExit();
    if (!roster) return;
    const rows = await checkArmy(roster);
    if (opts.json) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      console.log(renderArmy(rows));
    }
    // A missing CLI or a model the CLI does not list is a real problem worth a non-zero exit.
    if (rows.some((r) => !r.found || r.modelStatus === "unknown")) process.exitCode = 1;
  });

registerVaultCommands(program);
registerWorkspaceCommands(program);
registerLiveCommand(program);

await program.parseAsync(process.argv);

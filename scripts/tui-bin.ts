import process from "node:process";
import {
  AMADEUS_VERSION,
  configurePortableOpenTuiLibPath,
  formatTuiHelpText,
  parseTuiCliAction,
} from "./tui-cli.ts";

async function runBin(): Promise<void> {
  const action = parseTuiCliAction(process.argv.slice(2));
  if (action === "version") {
    process.stdout.write(`${AMADEUS_VERSION}\n`);
    return;
  }
  if (action === "help") {
    process.stdout.write(`${formatTuiHelpText(AMADEUS_VERSION)}\n`);
    return;
  }
  configurePortableOpenTuiLibPath({
    moduleUrl: import.meta.url,
    execPath: process.execPath,
    action,
    env: process.env,
  });
  const { runTuiMain } = await import("./tui.ts");
  await runTuiMain();
}

if (import.meta.main) {
  runBin().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[amadeus-tui] 启动失败: ${message}\n`);
    process.exit(1);
  });
}

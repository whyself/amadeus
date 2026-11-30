import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  buildAmadeusWindowsIco,
  computeSha256Hex,
  createZipArchive,
  extractZipArchiveToDir,
  formatSha256Sums,
  parseWindowsIcoContainer,
  toWindowsExecutableVersion,
  type ZipSourceEntry,
} from "./win-pack-utils.ts";

interface PackageMetadata {
  readonly version: string;
  readonly description: string;
  readonly author: string;
}

export interface BuildWindowsPortableOptions {
  readonly repoRoot?: string;
  readonly regenerateIcon?: boolean;
  readonly skipSmokeTest?: boolean;
}

export interface BuildWindowsPortableResult {
  readonly version: string;
  readonly windowsPeVersion: string;
  readonly stageDir: string;
  readonly exePath: string;
  readonly dllPath: string;
  readonly zipPath: string;
  readonly sha256SumsPath: string;
  readonly zipSha256: string;
  readonly zipSizeBytes: number;
  readonly exeSizeBytes: number;
  readonly bundledFiles: readonly string[];
}

const OPTIONAL_PORTABLE_FILES = [
  "LICENSE",
  "README.md",
  "CHANGELOG.md",
  "examples/models.yaml",
  "examples/mcp.json",
] as const;

async function readPackageMetadata(repoRoot: string): Promise<PackageMetadata> {
  const raw = await readFile(path.join(repoRoot, "package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid package.json root object.");
  }
  const record = parsed as Record<string, unknown>;
  const version = typeof record["version"] === "string" ? record["version"].trim() : "";
  if (version.length === 0) {
    throw new Error("package.json is missing a valid version string.");
  }
  const description =
    typeof record["description"] === "string" && record["description"].trim().length > 0
      ? record["description"].trim()
      : "Windows-native single-session personal AI agent";
  const author =
    typeof record["author"] === "string" && record["author"].trim().length > 0
      ? record["author"].trim()
      : "whyself";
  return { version, description, author };
}

async function ensureWindowsIconFile(repoRoot: string, regenerate: boolean): Promise<string> {
  const iconDir = path.join(repoRoot, "assets", "icons");
  const png512Path = path.join(iconDir, "amadeus-icon-512.png");
  const png256Path = path.join(iconDir, "amadeus-icon-256.png");
  const icoPath = path.join(iconDir, "amadeus.ico");

  if (!existsSync(png512Path) || !existsSync(png256Path)) {
    throw new Error("Missing required master PNG icons in assets/icons/.");
  }

  if (regenerate || !existsSync(icoPath)) {
    const [png512, png256] = await Promise.all([readFile(png512Path), readFile(png256Path)]);
    const icoBytes = buildAmadeusWindowsIco({
      png512: new Uint8Array(png512),
      png256: new Uint8Array(png256),
    });
    await writeFile(icoPath, icoBytes);
  }

  const existingIco = new Uint8Array(await readFile(icoPath));
  const parsed = parseWindowsIcoContainer(existingIco);
  const has256 = parsed.frames.some((f) => f.width === 256 && f.height === 256);
  if (!has256) {
    throw new Error("assets/icons/amadeus.ico does not contain a 256x256 frame.");
  }
  return icoPath;
}

async function collectDirectoryZipEntries(
  rootDir: string,
  currentDir: string = rootDir,
): Promise<ZipSourceEntry[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const collected: ZipSourceEntry[] = [];
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectDirectoryZipEntries(rootDir, fullPath);
      collected.push(...nested);
    } else if (entry.isFile()) {
      const relPosix = path.relative(rootDir, fullPath).replaceAll("\\", "/");
      const [fileBytes, fileStat] = await Promise.all([readFile(fullPath), stat(fullPath)]);
      collected.push({
        archivePath: relPosix,
        data: new Uint8Array(fileBytes),
        mtime: fileStat.mtime,
        executable: relPosix.toLowerCase().endsWith(".exe"),
      });
    }
  }
  return collected;
}

async function runSubprocess(
  cmd: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn([...cmd], {
    cwd,
    ...(env ? { env } : {}),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function runSubprocessChecked(
  cmd: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await runSubprocess(cmd, cwd, env);
  if (result.exitCode !== 0) {
    throw new Error(
      `Command failed (exit ${result.exitCode}): ${cmd.join(" ")}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

async function removeDirRobust(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rm(targetDir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 5) throw error;
      await Bun.sleep(120);
    }
  }
}

function assertValidSelfCheckReport(
  rawStdout: string,
  expectedIconPath: string,
  expectedDllPath: string,
): void {
  const parsedReport: unknown = JSON.parse(rawStdout.trim());
  if (typeof parsedReport !== "object" || parsedReport === null || Array.isArray(parsedReport)) {
    throw new Error(`Invalid --self-check JSON payload: ${rawStdout}`);
  }
  const report = parsedReport as Record<string, unknown>;
  if (
    report["ok"] !== true ||
    report["opentuiNative"] !== true ||
    report["iconExists"] !== true ||
    report["attachmentWorker"] !== true ||
    report["clipboardWorker"] !== true ||
    report["toastWorker"] !== true
  ) {
    throw new Error(`Isolated --self-check reported failure: ${rawStdout.trim()}`);
  }
  const reportedIconPath = typeof report["iconPath"] === "string" ? report["iconPath"] : "";
  if (path.resolve(reportedIconPath).toLowerCase() !== path.resolve(expectedIconPath).toLowerCase()) {
    throw new Error(
      `Portable icon path did not resolve next to executable: got "${reportedIconPath}", expected "${expectedIconPath}".`,
    );
  }
  const reportedDllPath =
    typeof report["opentuiLibPath"] === "string" ? report["opentuiLibPath"] : "";
  if (path.resolve(reportedDllPath).toLowerCase() !== path.resolve(expectedDllPath).toLowerCase()) {
    throw new Error(
      `Portable OpenTUI DLL path did not resolve next to executable: got "${reportedDllPath}", expected "${expectedDllPath}".`,
    );
  }
}

async function runIsolatedPortableSmokeTest(params: {
  readonly zipPath: string;
  readonly sha256SumsPath: string;
  readonly expectedVersion: string;
  readonly sourceOpenTuiDllPath: string;
}): Promise<void> {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "amadeus-portable-smoke-")));
  const extractDir = path.join(tempRoot, "app");
  const untrustedCwd = path.join(tempRoot, "untrusted-cwd");
  try {
    const [zipRaw, sumsRaw] = await Promise.all([
      readFile(params.zipPath),
      readFile(params.sha256SumsPath, "utf8"),
    ]);
    const zipBytes = new Uint8Array(zipRaw);
    const actualHash = computeSha256Hex(zipBytes);
    const expectedLine = `${actualHash}  ${path.basename(params.zipPath)}`;
    if (sumsRaw.trim() !== expectedLine) {
      throw new Error(
        `SHA256SUMS mismatch: expected "${expectedLine}", got "${sumsRaw.trim()}".`,
      );
    }

    await extractZipArchiveToDir(zipBytes, extractDir);

    const extractedExe = path.join(extractDir, "amadeus.exe");
    const extractedDll = path.join(extractDir, "lib", "opentui.dll");
    const extractedIcon = path.join(extractDir, "assets", "icons", "amadeus-icon-256.png");
    const extractedEnvExample = path.join(extractDir, ".env.example");
    if (
      !existsSync(extractedExe) ||
      !existsSync(extractedDll) ||
      !existsSync(extractedIcon) ||
      !existsSync(extractedEnvExample)
    ) {
      throw new Error("Extracted portable archive is missing required runtime files.");
    }

    await mkdir(untrustedCwd, { recursive: true });
    await writeFile(path.join(untrustedCwd, "bunfig.toml"), "[[[invalid-toml-decoy\n", "utf8");

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv["NODE_ENV"];
    delete cleanEnv["BUN_ENV"];
    delete cleanEnv["OPENTUI_LIB_PATH"];

    const versionRun = await runSubprocessChecked([extractedExe, "--version"], untrustedCwd, cleanEnv);
    if (versionRun.stdout.trim() !== params.expectedVersion) {
      throw new Error(
        `Unexpected --version output: expected "${params.expectedVersion}", got "${versionRun.stdout.trim()}".`,
      );
    }

    const helpRun = await runSubprocessChecked([extractedExe, "--help"], untrustedCwd, cleanEnv);
    if (!helpRun.stdout.includes("Amadeus") || !helpRun.stdout.includes("--version")) {
      throw new Error(`Unexpected --help output:\n${helpRun.stdout}`);
    }

    const cleanSelfCheck = await runSubprocessChecked(
      [extractedExe, "--self-check"],
      untrustedCwd,
      cleanEnv,
    );
    assertValidSelfCheckReport(cleanSelfCheck.stdout, extractedIcon, extractedDll);

    const overriddenEnv: NodeJS.ProcessEnv = {
      ...cleanEnv,
      OPENTUI_LIB_PATH: path.join(tempRoot, "nonexistent-external-opentui.dll"),
    };
    const overrideSelfCheck = await runSubprocessChecked(
      [extractedExe, "--self-check"],
      extractDir,
      overriddenEnv,
    );
    assertValidSelfCheckReport(overrideSelfCheck.stdout, extractedIcon, extractedDll);

    const backupDll = `${extractedDll}.bak`;
    await rename(extractedDll, backupDll);
    try {
      const missingDllEnv: NodeJS.ProcessEnv = {
        ...cleanEnv,
        OPENTUI_LIB_PATH: params.sourceOpenTuiDllPath,
      };
      const missingDllRes = await runSubprocess(
        [extractedExe, "--self-check"],
        extractDir,
        missingDllEnv,
      );
      if (missingDllRes.exitCode === 0) {
        throw new Error(
          "--self-check must fail when bundled lib/opentui.dll is missing even if external OPENTUI_LIB_PATH is set.",
        );
      }
    } finally {
      await rename(backupDll, extractedDll);
    }
  } finally {
    await removeDirRobust(tempRoot);
  }
}

export async function buildWindowsPortablePackage(
  options?: BuildWindowsPortableOptions,
): Promise<BuildWindowsPortableResult> {
  const repoRoot = path.resolve(options?.repoRoot ?? process.cwd());
  const meta = await readPackageMetadata(repoRoot);
  const windowsPeVersion = toWindowsExecutableVersion(meta.version);
  const icoPath = await ensureWindowsIconFile(repoRoot, options?.regenerateIcon === true);
  const sourceOpenTuiDllPath = path.join(
    repoRoot,
    "node_modules",
    "@opentui",
    "core-win32-x64",
    "opentui.dll",
  );
  if (!existsSync(sourceOpenTuiDllPath)) {
    throw new Error(`Missing OpenTUI Windows x64 native library at "${sourceOpenTuiDllPath}".`);
  }

  const distDir = path.join(repoRoot, "dist");
  const stageDir = path.join(distDir, "amadeus-win-x64");
  const exePath = path.join(stageDir, "amadeus.exe");
  const dllPath = path.join(stageDir, "lib", "opentui.dll");
  const zipPath = path.join(distDir, "amadeus-win-x64.zip");
  const sha256SumsPath = path.join(distDir, "SHA256SUMS.txt");

  await removeDirRobust(stageDir);
  await rm(zipPath, { force: true });
  await rm(sha256SumsPath, { force: true });
  await mkdir(path.join(stageDir, "assets", "icons"), { recursive: true });
  await mkdir(path.join(stageDir, "lib"), { recursive: true });

  const compileArgs = [
    process.execPath,
    "build",
    "--compile",
    "--no-compile-autoload-bunfig",
    "--target=bun-windows-x64",
    "--root",
    ".",
    "scripts/tui-bin.ts",
    "src/tui/platform/clipboard-worker.ts",
    "src/tui/platform/win-toast-worker.ts",
    "src/host/win-attachment-worker.ts",
    "--outfile",
    exePath,
    `--windows-icon=${icoPath}`,
    "--windows-title=Amadeus",
    `--windows-description=${meta.description}`,
    `--windows-publisher=${meta.author}`,
    `--windows-version=${windowsPeVersion}`,
    `--windows-copyright=Copyright (c) 2026 ${meta.author}`,
  ];

  await runSubprocessChecked(compileArgs, repoRoot);

  await copyFile(sourceOpenTuiDllPath, dllPath);
  await copyFile(
    path.join(repoRoot, "assets", "icons", "amadeus-icon-256.png"),
    path.join(stageDir, "assets", "icons", "amadeus-icon-256.png"),
  );
  await copyFile(
    path.join(repoRoot, ".env.example"),
    path.join(stageDir, ".env.example"),
  );

  for (const relFile of OPTIONAL_PORTABLE_FILES) {
    const srcFile = path.join(repoRoot, ...relFile.split("/"));
    if (existsSync(srcFile)) {
      const dstFile = path.join(stageDir, ...relFile.split("/"));
      await mkdir(path.dirname(dstFile), { recursive: true });
      await copyFile(srcFile, dstFile);
    }
  }

  const zipSourceEntries = await collectDirectoryZipEntries(stageDir);
  const zipBytes = createZipArchive(zipSourceEntries);
  await writeFile(zipPath, zipBytes);

  const zipSha256 = computeSha256Hex(zipBytes);
  const sumsContent = formatSha256Sums([
    { fileName: path.basename(zipPath), sha256Hex: zipSha256 },
  ]);
  await writeFile(sha256SumsPath, sumsContent, "utf8");

  if (process.platform === "win32" && options?.skipSmokeTest !== true) {
    await runIsolatedPortableSmokeTest({
      zipPath,
      sha256SumsPath,
      expectedVersion: meta.version,
      sourceOpenTuiDllPath,
    });
  }

  const [exeStat, zipStat] = await Promise.all([stat(exePath), stat(zipPath)]);
  const bundledFiles = zipSourceEntries
    .map((e) => e.archivePath)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    version: meta.version,
    windowsPeVersion,
    stageDir,
    exePath,
    dllPath,
    zipPath,
    sha256SumsPath,
    zipSha256,
    zipSizeBytes: zipStat.size,
    exeSizeBytes: exeStat.size,
    bundledFiles,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const regenerateIcon = argv.includes("--regenerate-icon");
  const skipSmokeTest = argv.includes("--skip-smoke-test");

  buildWindowsPortablePackage({ regenerateIcon, skipSmokeTest })
    .then((result) => {
      const exeMiB = (result.exeSizeBytes / (1024 * 1024)).toFixed(2);
      const zipMiB = (result.zipSizeBytes / (1024 * 1024)).toFixed(2);
      process.stdout.write(
        [
          `[build:win] 构建完成 (v${result.version} / PE ${result.windowsPeVersion})`,
          `  可执行文件: ${result.exePath} (${exeMiB} MiB)`,
          `  原生动态库: ${result.dllPath}`,
          `  便携压缩包: ${result.zipPath} (${zipMiB} MiB)`,
          `  SHA-256   : ${result.zipSha256}`,
          `  打包清单  : ${result.bundledFiles.join(", ")}`,
        ].join("\n") + "\n",
      );
    })
    .catch((error) => {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      process.stderr.write(`[build:win] 构建失败: ${message}\n`);
      process.exit(1);
    });
}

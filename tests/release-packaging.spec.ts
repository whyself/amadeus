import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AMADEUS_VERSION,
  formatTuiHelpText,
  parseTuiCliAction,
  runTuiRuntimeSelfCheck,
} from "../scripts/tui.ts";
import {
  configurePortableOpenTuiLibPath,
  isBundledExecutableUrl,
  resolvePortableOpenTuiDllPath,
} from "../scripts/tui-cli.ts";
import { checkSourceArchitecture } from "../scripts/verify-arch.ts";
import {
  buildAmadeusWindowsIco,
  buildWindowsIcoContainer,
  computeSha256Hex,
  createZipArchive,
  decodeRgbaPng,
  downsampleRgbaArea,
  extractZipArchiveToDir,
  formatSha256Sums,
  normalizeZipEntryPath,
  parseWindowsIcoContainer,
  readZipEntries,
  toWindowsExecutableVersion,
  validatePngStream,
} from "../scripts/win-pack-utils.ts";
import { resolveAttachmentWorkerUrl } from "../src/index.ts";
import {
  resolveBundledRootUrl,
  resolveDefaultAmadeusIconPath,
  resolveWinToastWorkerUrl,
} from "../src/tui/platform/win-toast.ts";
import { resolveClipboardWorkerUrl } from "../src/tui/platform/windows.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

describe("Windows 图标容器、PNG 完整性与 PE 版本号", () => {
  test("assets/icons/amadeus.ico 结构合法、全透明像素 RGB 归零且与基准 PNG 确定性一致", () => {
    const icoPath = path.join(REPO_ROOT, "assets", "icons", "amadeus.ico");
    const png512Path = path.join(REPO_ROOT, "assets", "icons", "amadeus-icon-512.png");
    const png256Path = path.join(REPO_ROOT, "assets", "icons", "amadeus-icon-256.png");

    expect(existsSync(icoPath)).toBe(true);
    const committedIco = new Uint8Array(readFileSync(icoPath));
    const png512 = new Uint8Array(readFileSync(png512Path));
    const png256 = new Uint8Array(readFileSync(png256Path));

    const decoded512 = decodeRgbaPng(png512);
    expect(decoded512.width).toBe(512);
    expect(decoded512.height).toBe(512);
    expect(decoded512.rgba.byteLength).toBe(512 * 512 * 4);

    const parsed = parseWindowsIcoContainer(committedIco);
    expect(parsed.type).toBe(1);
    expect(parsed.count).toBe(8);
    expect(
      parsed.frames.map((f) => `${f.width}x${f.height}:${f.format}:${f.bitCount}`),
    ).toEqual([
      "16x16:dib:32",
      "24x24:dib:32",
      "32x32:dib:32",
      "48x48:dib:32",
      "64x64:dib:32",
      "96x96:dib:32",
      "128x128:dib:32",
      "256x256:png:32",
    ]);

    for (const frame of parsed.frames) {
      if (frame.format !== "dib") continue;
      const xorStart = frame.byteOffset + 40;
      const pixelCount = frame.width * frame.height;
      for (let p = 0; p < pixelCount; p++) {
        const idx = xorStart + p * 4;
        const alpha = committedIco[idx + 3] ?? 0;
        if (alpha === 0) {
          expect(committedIco[idx]).toBe(0);
          expect(committedIco[idx + 1]).toBe(0);
          expect(committedIco[idx + 2]).toBe(0);
        }
      }
    }

    const rebuilt = buildAmadeusWindowsIco({ png512, png256 });
    expect(Buffer.from(rebuilt).equals(Buffer.from(committedIco))).toBe(true);
  });

  test("downsampleRgbaArea 在微弱 alpha 舍入为 0 时强制清零 RGB 通道", () => {
    const src = new Uint8Array(4 * 4 * 4);
    src[0] = 250;
    src[1] = 120;
    src[2] = 60;
    src[3] = 1;
    const dst = downsampleRgbaArea(src, 4, 4, 1, 1);
    expect(Array.from(dst)).toEqual([0, 0, 0, 0]);
  });

  test("validatePngStream 与 parseWindowsIcoContainer 严格拒绝截断、损坏或尾随垃圾 PNG", () => {
    const png256 = new Uint8Array(
      readFileSync(path.join(REPO_ROOT, "assets", "icons", "amadeus-icon-256.png")),
    );
    expect(validatePngStream(png256).width).toBe(256);

    const truncatedPng = png256.subarray(0, png256.byteLength - 12);
    expect(() => validatePngStream(truncatedPng)).toThrow();

    const trailingBytesPng = new Uint8Array(png256.byteLength + 4);
    trailingBytesPng.set(png256, 0);
    expect(() => validatePngStream(trailingBytesPng)).toThrow();

    const corruptedCrcPng = new Uint8Array(png256);
    corruptedCrcPng[corruptedCrcPng.byteLength - 1] =
      (corruptedCrcPng[corruptedCrcPng.byteLength - 1] ?? 0) ^ 0xff;
    expect(() => validatePngStream(corruptedCrcPng)).toThrow();

    expect(() =>
      parseWindowsIcoContainer(
        buildWindowsIcoContainer([
          { width: 256, height: 256, bitCount: 32, payload: truncatedPng },
        ]),
      ),
    ).toThrow();
    expect(() => parseWindowsIcoContainer(new Uint8Array(10))).toThrow();
  });

  test("toWindowsExecutableVersion 精确映射正式版与预发布版至 4 段 16 位版本号", () => {
    expect(toWindowsExecutableVersion("0.1.0")).toBe("0.1.0.0");
    expect(toWindowsExecutableVersion("0.1.0-alpha.1")).toBe("0.1.0.1");
    expect(toWindowsExecutableVersion("v1.2.3-rc.14+20261130")).toBe("1.2.3.14");
    expect(toWindowsExecutableVersion("2.4.6-beta")).toBe("2.4.6.0");
    expect(toWindowsExecutableVersion("0.1.0-alpha.99999")).toBe("0.1.0.65535");
    expect(() => toWindowsExecutableVersion("invalid")).toThrow();
  });
});

describe("纯原生 ZIP32 归档安全边界与 SHA256SUMS", () => {
  test("ZIP 归档往返、CRC32 完整性、空目录解包与 SHA256SUMS 格式", async () => {
    const repeatedText = new TextEncoder().encode("Amadeus Windows Portable Archive\n".repeat(120));
    const emptyBytes = new Uint8Array(0);
    const tinyBinary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);

    const zipBytes = createZipArchive([
      { archivePath: "assets\\icons\\sample.bin", data: tinyBinary },
      { archivePath: "README.txt", data: repeatedText },
      { archivePath: "empty.dat", data: emptyBytes },
    ]);

    const entries = readZipEntries(zipBytes);
    expect(entries.map((e) => e.archivePath)).toEqual([
      "README.txt",
      "assets/icons/sample.bin",
      "empty.dat",
    ]);
    expect(entries[0]?.compressionMethod).toBe(8);
    expect(entries[2]?.compressionMethod).toBe(0);

    const tempBase = await mkdtemp(path.join(os.tmpdir(), "amadeus-zip-test-"));
    try {
      const targetDir = path.join(tempBase, "fresh-out");
      const written = await extractZipArchiveToDir(zipBytes, targetDir);
      expect(written).toHaveLength(3);
      const restoredReadme = new Uint8Array(
        await readFile(path.join(targetDir, "README.txt")),
      );
      const restoredBin = new Uint8Array(
        await readFile(path.join(targetDir, "assets", "icons", "sample.bin")),
      );
      expect(Buffer.from(restoredReadme).equals(Buffer.from(repeatedText))).toBe(true);
      expect(Buffer.from(restoredBin).equals(Buffer.from(tinyBinary))).toBe(true);

      let nonEmptyRejected = false;
      try {
        await extractZipArchiveToDir(zipBytes, targetDir);
      } catch {
        nonEmptyRejected = true;
      }
      expect(nonEmptyRejected).toBe(true);

      const junctionSource = path.join(tempBase, "real-empty");
      const junctionLink = path.join(tempBase, "link-dest");
      await mkdir(junctionSource, { recursive: true });
      await symlink(junctionSource, junctionLink, process.platform === "win32" ? "junction" : "dir");
      let symlinkRejected = false;
      try {
        await extractZipArchiveToDir(zipBytes, junctionLink);
      } catch {
        symlinkRejected = true;
      }
      expect(symlinkRejected).toBe(true);
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }

    const digest = computeSha256Hex(new TextEncoder().encode("amadeus"));
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(
      formatSha256Sums([{ fileName: "amadeus-win-x64.zip", sha256Hex: digest.toUpperCase() }]),
    ).toBe(`${digest}  amadeus-win-x64.zip\n`);
    expect(() =>
      formatSha256Sums([{ fileName: "dist/amadeus-win-x64.zip", sha256Hex: digest }]),
    ).toThrow();
  });

  test("严格拒绝不安全路径、超长文件名、头不一致、加密标志与解压越界", () => {
    const sample = new TextEncoder().encode("hello amadeus ".repeat(40));
    const zipBytes = createZipArchive([{ archivePath: "doc.txt", data: sample }]);

    expect(() => normalizeZipEntryPath("../escape.dll")).toThrow();
    expect(() => normalizeZipEntryPath("C:/Windows/System32/cmd.exe")).toThrow();
    expect(() => normalizeZipEntryPath("/etc/passwd")).toThrow();
    expect(() => normalizeZipEntryPath("data.txt:stream")).toThrow();
    expect(() => normalizeZipEntryPath("dir /file.txt")).toThrow();
    expect(() => normalizeZipEntryPath("dir/file.txt ")).toThrow();
    expect(() => normalizeZipEntryPath("dir./file.txt")).toThrow();
    expect(() => normalizeZipEntryPath("dir/file.")).toThrow();
    expect(() => normalizeZipEntryPath("CON")).toThrow();
    expect(() => normalizeZipEntryPath("NUL.txt")).toThrow();
    expect(() => normalizeZipEntryPath("sub/com1.exe")).toThrow();
    expect(() => normalizeZipEntryPath("sub/LPT9.log")).toThrow();
    expect(() => normalizeZipEntryPath("aux.json")).toThrow();
    expect(() => normalizeZipEntryPath("PRN")).toThrow();

    const oversizedName = `${"a".repeat(65532)}.txt`;
    expect(() =>
      createZipArchive([{ archivePath: oversizedName, data: new Uint8Array([1]) }]),
    ).toThrow();

    expect(() =>
      createZipArchive([
        { archivePath: "amadeus.exe", data: sample },
        { archivePath: "AMADEUS.EXE", data: sample },
      ]),
    ).toThrow();

    const localMethodTampered = new Uint8Array(zipBytes);
    localMethodTampered[8] = 0;
    expect(() => readZipEntries(localMethodTampered)).toThrow();

    const encryptedTampered = new Uint8Array(zipBytes);
    const eocdView = new DataView(
      encryptedTampered.buffer,
      encryptedTampered.byteOffset,
      encryptedTampered.byteLength,
    );
    const cdOffset = eocdView.getUint32(encryptedTampered.byteLength - 6, true);
    eocdView.setUint16(6, 0x0801, true);
    eocdView.setUint16(cdOffset + 8, 0x0801, true);
    expect(() => readZipEntries(encryptedTampered)).toThrow();

    const bombTampered = new Uint8Array(zipBytes);
    const bombView = new DataView(
      bombTampered.buffer,
      bombTampered.byteOffset,
      bombTampered.byteLength,
    );
    bombView.setUint32(22, 16, true);
    bombView.setUint32(cdOffset + 24, 16, true);
    expect(() => readZipEntries(bombTampered)).toThrow();
  });
});

describe("双态路径定位、便携 OpenTUI DLL 配置、CLI 与工作流合规", () => {
  test("resolveBundledRootUrl 与 3 个后台 Worker URL 在源码态和编译态精准解析", () => {
    const winBundledExe = "file:///B:/%7EBUN/root/amadeus.exe";
    const winBundledSub = "file:///B:/~BUN/root/scripts/tui.js";
    const unixBundled = "file:///$bunfs/root/amadeus";
    const diskFakeBun = "file:///C:/~BUN/root/fake.ts";

    expect(resolveBundledRootUrl(winBundledExe)).toBe("file:///B:/~BUN/root/");
    expect(resolveBundledRootUrl(winBundledSub)).toBe("file:///B:/~BUN/root/");
    expect(resolveBundledRootUrl(unixBundled)).toBe("file:///$bunfs/root/");
    expect(resolveBundledRootUrl(diskFakeBun)).toBeNull();
    expect(isBundledExecutableUrl(winBundledExe)).toBe(true);
    expect(isBundledExecutableUrl(diskFakeBun)).toBe(false);

    expect(resolveWinToastWorkerUrl(winBundledExe)).toBe(
      "file:///B:/~BUN/root/src/tui/platform/win-toast-worker.js",
    );
    expect(resolveClipboardWorkerUrl(winBundledExe)).toBe(
      "file:///B:/~BUN/root/src/tui/platform/clipboard-worker.js",
    );
    expect(resolveAttachmentWorkerUrl(winBundledExe)).toBe(
      "file:///B:/~BUN/root/src/host/win-attachment-worker.js",
    );

    const sourceToastModule = "file:///D:/workspace/amadeus/src/tui/platform/win-toast.ts";
    const sourceWinModule = "file:///D:/workspace/amadeus/src/tui/platform/windows.ts";
    const sourceHostModule = "file:///D:/workspace/amadeus/src/host/attachments.ts";

    expect(resolveWinToastWorkerUrl(sourceToastModule)).toBe(
      "file:///D:/workspace/amadeus/src/tui/platform/win-toast-worker.ts",
    );
    expect(resolveClipboardWorkerUrl(sourceWinModule)).toBe(
      "file:///D:/workspace/amadeus/src/tui/platform/clipboard-worker.ts",
    );
    expect(resolveAttachmentWorkerUrl(sourceHostModule)).toBe(
      "file:///D:/workspace/amadeus/src/host/win-attachment-worker.ts",
    );
  });

  test("configurePortableOpenTuiLibPath 正确设置便携 DLL 并在 self_check 模式下强制防假绿", () => {
    const fakeExe = path.join("D:", "Portable", "Amadeus", "amadeus.exe");
    const expectedDll = resolvePortableOpenTuiDllPath(fakeExe);
    expect(expectedDll).toBe(path.join("D:", "Portable", "Amadeus", "lib", "opentui.dll"));

    const sourceEnv: Record<string, string | undefined> = {};
    const sourceRes = configurePortableOpenTuiLibPath({
      moduleUrl: "file:///D:/workspace/amadeus/scripts/tui-bin.ts",
      execPath: fakeExe,
      action: "run",
      env: sourceEnv,
      fileExists: () => true,
    });
    expect(sourceRes.applied).toBe(false);
    expect(sourceEnv["OPENTUI_LIB_PATH"]).toBeUndefined();

    const runEnv: Record<string, string | undefined> = {};
    const runRes = configurePortableOpenTuiLibPath({
      moduleUrl: "file:///B:/%7EBUN/root/amadeus.exe",
      execPath: fakeExe,
      action: "run",
      env: runEnv,
      fileExists: (p) => p === expectedDll,
    });
    expect(runRes).toEqual({ applied: true, dllPath: expectedDll });
    expect(runEnv["OPENTUI_LIB_PATH"]).toBe(expectedDll);

    const selfCheckEnv: Record<string, string | undefined> = {
      OPENTUI_LIB_PATH: "C:\\external\\fake-opentui.dll",
    };
    const selfCheckRes = configurePortableOpenTuiLibPath({
      moduleUrl: "file:///B:/%7EBUN/root/amadeus.exe",
      execPath: fakeExe,
      action: "self_check",
      env: selfCheckEnv,
      fileExists: (p) => p === expectedDll,
    });
    expect(selfCheckRes).toEqual({ applied: true, dllPath: expectedDll });
    expect(selfCheckEnv["OPENTUI_LIB_PATH"]).toBe(expectedDll);

    expect(() =>
      configurePortableOpenTuiLibPath({
        moduleUrl: "file:///B:/%7EBUN/root/amadeus.exe",
        execPath: fakeExe,
        action: "self_check",
        env: { OPENTUI_LIB_PATH: "C:\\external\\opentui.dll" },
        fileExists: () => false,
      }),
    ).toThrow(/Missing bundled OpenTUI native library/);
  });

  test("resolveDefaultAmadeusIconPath 支持源码目录、编译虚拟目录与便携可执行同级回退", async () => {
    const defaultIcon = resolveDefaultAmadeusIconPath();
    expect(existsSync(defaultIcon)).toBe(true);
    expect(defaultIcon.endsWith(path.join("assets", "icons", "amadeus-icon-256.png"))).toBe(true);

    const bundledIcon = resolveDefaultAmadeusIconPath(
      "file:///B:/%7EBUN/root/amadeus.exe",
      path.join("D:", "Apps", "Amadeus", "amadeus.exe"),
    );
    expect(bundledIcon).toBe(
      path.join("D:", "Apps", "Amadeus", "assets", "icons", "amadeus-icon-256.png"),
    );

    const portableDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-icon-fallback-"));
    try {
      const iconTarget = path.join(portableDir, "assets", "icons", "amadeus-icon-256.png");
      await mkdir(path.dirname(iconTarget), { recursive: true });
      await writeFile(iconTarget, new Uint8Array([137, 80, 78, 71]));
      const nonExistentModuleUrl = pathToFileURL(
        path.join(portableDir, "deep", "nested", "bundle", "entry.js"),
      ).href;
      const fakeExePath = path.join(portableDir, "amadeus.exe");
      expect(resolveDefaultAmadeusIconPath(nonExistentModuleUrl, fakeExePath)).toBe(iconTarget);
    } finally {
      await rm(portableDir, { recursive: true, force: true });
    }
  });

  test("parseTuiCliAction、formatTuiHelpText 与 runTuiRuntimeSelfCheck 准确可靠", async () => {
    expect(parseTuiCliAction([])).toBe("run");
    expect(parseTuiCliAction(["--data-dir", "C:\\Users\\alice\\.amadeus"])).toBe("run");
    expect(parseTuiCliAction(["--version"])).toBe("version");
    expect(parseTuiCliAction(["-v"])).toBe("version");
    expect(parseTuiCliAction(["--help"])).toBe("help");
    expect(parseTuiCliAction(["-h"])).toBe("help");
    expect(parseTuiCliAction(["--self-check"])).toBe("self_check");
    expect(parseTuiCliAction(["--data-dir", "C:\\Users\\alice\\.amadeus", "--version"])).toBe(
      "version",
    );
    expect(parseTuiCliAction(["--help", "--version"])).toBe("help");
    expect(parseTuiCliAction(["--", "--version"])).toBe("run");

    const helpText = formatTuiHelpText("0.1.0-alpha.1");
    expect(helpText).toContain("Amadeus v0.1.0-alpha.1");
    expect(helpText).toContain("--version");
    expect(helpText).toContain("--help");
    expect(helpText).toContain("--data-dir");
    expect(helpText).toContain("--models-config");

    const selfCheck = await runTuiRuntimeSelfCheck();
    expect(selfCheck.ok).toBe(true);
    expect(selfCheck.version).toBe(AMADEUS_VERSION);
    expect(selfCheck.opentuiNative).toBe(true);
    expect(selfCheck.iconExists).toBe(true);
    expect(selfCheck.attachmentWorker).toBe(true);
    expect(selfCheck.clipboardWorker).toBe(true);
    expect(selfCheck.toastWorker).toBe(true);
  });

  test("打包脚本与 GitHub Actions 流水线严守架构红线、40 位 SHA 固定与最小权限分 Job", () => {
    for (const scriptRel of [
      "scripts/win-pack-utils.ts",
      "scripts/tui-cli.ts",
      "scripts/tui-bin.ts",
      "scripts/tui.ts",
      "scripts/build-win.ts",
    ]) {
      const content = readFileSync(path.join(REPO_ROOT, scriptRel), "utf8");
      const violations = checkSourceArchitecture(scriptRel, content);
      expect(violations).toEqual([]);
    }

    const ciYml = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const releaseYml = readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );

    const assertAllUsesPinnedTo40HexSha = (yamlText: string): void => {
      const usesMatches = [...yamlText.matchAll(/^\s*uses:\s*([^\s#]+)/gm)];
      expect(usesMatches.length).toBeGreaterThan(0);
      for (const match of usesMatches) {
        const ref = match[1] ?? "";
        expect(ref).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/);
      }
    };

    assertAllUsesPinnedTo40HexSha(ciYml);
    assertAllUsesPinnedTo40HexSha(releaseYml);

    expect(ciYml).toContain("windows-latest");
    expect(ciYml).toContain("actions/checkout@11d5960a326750d5838078e36cf38b85af677262");
    expect(ciYml).toContain("persist-credentials: false");
    expect(ciYml).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6");
    expect(ciYml).toContain("bun install --frozen-lockfile");
    expect(ciYml).toContain("bun run check:arch");
    expect(ciYml).toContain("bun run check:arch-docs");
    expect(ciYml).toContain("bun run build:win");

    expect(releaseYml).toContain('tags:\n      - "v*"');
    expect(releaseYml).toContain("permissions: {}");
    expect(releaseYml).toContain("actions/checkout@11d5960a326750d5838078e36cf38b85af677262");
    expect(releaseYml).toContain("persist-credentials: false");
    expect(releaseYml).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6");
    expect(releaseYml).toContain("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02");
    expect(releaseYml).toContain(
      "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
    );
    expect(releaseYml).toContain(
      "softprops/action-gh-release@3bb12739c298aeb8a4eeaf626c5b8d85266b0e65",
    );
    expect(releaseYml).toContain("contents: read");
    expect(releaseYml).toContain("contents: write");
    expect(releaseYml).toContain("needs: build");
    expect(releaseYml).toContain("[System.StringComparison]::Ordinal");
    expect(releaseYml).toContain("dist/amadeus-win-x64.zip");
    expect(releaseYml).toContain("dist/SHA256SUMS.txt");
    expect(releaseYml).toContain("prerelease: ${{ needs.build.outputs.prerelease == 'true' }}");

    const semverLineMatch = releaseYml.match(/\$semverPattern\s*=\s*'([^']+)'/);
    expect(semverLineMatch?.[1]).toBeDefined();
    const semverRe = new RegExp(semverLineMatch?.[1] ?? "");
    expect(semverRe.exec("v0.1.0-alpha.1")?.[4]).toBe("alpha.1");
    expect(semverRe.exec("v0.1.0-0")?.[4]).toBe("0");
    expect(semverRe.exec("v0.1.0-0a")?.[4]).toBe("0a");
    expect(semverRe.exec("v0.1.0+build-123")?.[4]).toBeUndefined();
    expect(semverRe.exec("v0.1.0+001")?.[4]).toBeUndefined();
    expect(semverRe.test("v0.1.0-01")).toBe(false);
    expect(semverRe.test("v0.1.0-alpha.01")).toBe(false);
    expect(semverRe.test("V0.1.0")).toBe(false);
  });
});

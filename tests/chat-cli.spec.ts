import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildSharedPathPolicy,
  completeCliInput,
  extractAtAttachments,
  loadCliPluginsConfig,
  parseCliPluginsYaml,
  resolveCliDataDir,
  resolvePluginConfigPath,
  sanitizeTerminalText,
  saveCliPluginsConfig,
  setCliPluginEnabledInConfig,
  updateCliPluginSetting,
} from "../scripts/chat.ts";
import type { CliPluginsConfig } from "../scripts/chat.ts";
import { evaluatePathAccess } from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amadeus-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("CLI Tab 补全与 @ 文件引入", () => {
  test("补全斜杠命令、/mode 与 /new 参数、@ 近期文件与本地路径以及普通路径", async () => {
    const root = await makeTempDir();
    const sessionsDir = path.join(root, "sessions");
    await mkdir(path.join(sessionsDir, "main"), { recursive: true });
    await mkdir(path.join(sessionsDir, "work_notes"), { recursive: true });
    await mkdir(path.join(root, "src", "session"), { recursive: true });
    await writeFile(path.join(root, "src", "index.ts"), "export {};\n", "utf8");
    await writeFile(path.join(root, "src", "session", "store.ts"), "export {};\n", "utf8");
    await writeFile(path.join(root, "my doc.md"), "# doc\n", "utf8");

    const ctx = {
      commands: ["/help", "/stats", "/mode", "/compact"],
      sessionsDir,
      workspaceDir: root,
      recentFiles: ["src/session/store.ts"],
    };

    const [cmdHits, cmdSub] = completeCliInput("/st", ctx);
    expect(cmdSub).toBe("/st");
    expect(cmdHits).toEqual(["/stats", "/stop"]);

    const [modeHits, modeSub] = completeCliInput("/mode f", ctx);
    expect(modeSub).toBe("f");
    expect(modeHits).toEqual(["full_access"]);

    const [newHits, newSub] = completeCliInput("/new m", ctx);
    expect(newSub).toBe("m");
    expect(newHits).toEqual(["main"]);

    const [atRootHits, atRootSub] = completeCliInput("看看 @", ctx);
    expect(atRootSub).toBe("@");
    expect(atRootHits[0]).toBe("@src/session/store.ts");
    expect(atRootHits).toContain("@src/");
    expect(atRootHits).toContain('@"my doc.md"');

    const [atSubHits, atSub] = completeCliInput("看看 @src/", ctx);
    expect(atSub).toBe("@src/");
    expect(atSubHits).toContain("@src/index.ts");
    expect(atSubHits).toContain("@src/session/");

    const [pathHits, pathSub] = completeCliInput("open src/in", ctx);
    expect(pathSub).toBe("src/in");
    expect(pathHits).toEqual(["src/index.ts"]);
  });

  test("extractAtAttachments 识别真实文本与图片文件、支持带空格引号路径并跳过代码块与非文件", async () => {
    const root = await makeTempDir();
    const notePath = path.join(root, "notes.txt");
    const spacedPath = path.join(root, "my screenshot.png");
    const codeOnlyPath = path.join(root, "ignored.txt");
    await writeFile(notePath, "hello", "utf8");
    await writeFile(spacedPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(codeOnlyPath, "inside code", "utf8");

    const prompt = [
      '请分析 @notes.txt，再结合 @"my screenshot.png" 看看。',
      "邮箱 user@notes.txt 不算，不存在的 @not_exists.txt 也不算。",
      "行内 `@ignored.txt` 不算。",
      "```ts",
      "@ignored.txt",
      "```",
    ].join("\n");

    const attachments = extractAtAttachments(prompt, root);
    expect(attachments).toEqual([
      { kind: "file", path: notePath },
      { kind: "image_path", path: spacedPath },
    ]);
  });

  test("支持 @上下文出现过的文件短名 与 直接拖入终端的绝对路径/带空格引号路径", async () => {
    const workspace = await makeTempDir();
    const externalDir = await makeTempDir();
    const contextDoc = path.join(externalDir, "制图员.md");
    const draggedPlain = path.join(externalDir, "report.txt");
    const draggedSpaced = path.join(externalDir, "screen shot.png");
    await writeFile(contextDoc, "# 制图员", "utf8");
    await writeFile(draggedPlain, "plain", "utf8");
    await writeFile(draggedSpaced, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const prompt = [
      "请对比 @制图员.md 和我拖进来的文件：",
      draggedPlain,
      `& '${draggedSpaced}'`,
    ].join("\n");

    const attachments = extractAtAttachments(prompt, workspace, [contextDoc]);
    expect(attachments).toEqual([
      { kind: "file", path: contextDoc },
      { kind: "file", path: draggedPlain },
      { kind: "image_path", path: draggedSpaced },
    ]);
  });

  test("补全 /plugins 子命令、插件名、配置键与枚举值", async () => {
    const root = await makeTempDir();
    const ctx = {
      commands: ["/help", "/plugins", "/dsweb", "/mcp"],
      plugins: ["mcp", "ds-web-tools"],
      sessionsDir: path.join(root, "sessions"),
      workspaceDir: root,
      recentFiles: [],
    };

    expect(completeCliInput("/plugins ", ctx)).toEqual([
      ["list", "enable", "disable", "config", "set", "reload", "init"],
      "",
    ]);
    expect(completeCliInput("/plugins en", ctx)).toEqual([["enable"], "en"]);
    expect(completeCliInput("/plugins enable ", ctx)).toEqual([["mcp", "ds-web-tools"], ""]);
    expect(completeCliInput("/plugins disable d", ctx)).toEqual([["ds-web-tools"], "d"]);
    expect(completeCliInput("/plugins set ds-web-tools ", ctx)).toEqual([
      ["conflictPolicy", "allowedDomains", "denyDomains", "localization"],
      "",
    ]);
    expect(completeCliInput("/plugins set ds-web-tools conflictPolicy y", ctx)).toEqual([
      ["yield_to_native"],
      "y",
    ]);
    expect(completeCliInput("/plugins set ds-web-tools allowedDomains c", ctx)).toEqual([
      ["clear"],
      "c",
    ]);
    expect(completeCliInput("/plugins set mcp c", ctx)).toEqual([["configFile"], "c"]);
    expect(completeCliInput("/plugins set mind ", ctx)).toEqual([
      ["dataDir", "injectSoul", "injectMemory", "autoDaydream", "indexExternalSessions"],
      "",
    ]);
    expect(completeCliInput("/plugins set mind autoDaydream f", ctx)).toEqual([["false"], "f"]);
    expect(completeCliInput("/plugins set mind indexExternalSessions t", ctx)).toEqual([["true"], "t"]);
    expect(completeCliInput("/mind ", ctx)).toEqual([["status", "sync", "toggle"], ""]);
    expect(completeCliInput("/mind toggle s", ctx)).toEqual([["soul"], "s"]);
    expect(completeCliInput("/mind toggle e", ctx)).toEqual([["external"], "e"]);
  });

  test("plugins.yaml 解析、持久化往返、顺序保留、配置修改与非法值拦截", async () => {
    const root = await makeTempDir();
    const pluginsYamlPath = path.join(root, "plugins.yaml");
    const defaults: CliPluginsConfig = {
      plugins: [
        { id: "mcp", enabled: true, config: { configFile: "./mcp.json" } },
        {
          id: "ds-web-tools",
          enabled: true,
          config: {
            conflictPolicy: "yield_to_native",
          },
        },
      ],
    };

    const missing = await loadCliPluginsConfig(pluginsYamlPath, defaults);
    expect(missing.existsOnDisk).toBe(false);
    expect(missing.config).toEqual(defaults);

    const toggled = setCliPluginEnabledInConfig(defaults, "ds-web-tools", false);
    const updatedPolicy = updateCliPluginSetting(
      toggled,
      "ds-web-tools",
      "conflictPolicy",
      "force_plugin",
    );
    const updatedLocalization = updateCliPluginSetting(
      updatedPolicy.nextConfig,
      "ds-web-tools",
      "localization",
      "zh-CN",
    );
    const updatedDomains = updateCliPluginSetting(
      updatedLocalization.nextConfig,
      "ds-web-tools",
      "allowedDomains",
      "example.com, *.github.com",
    );
    const updatedMcp = updateCliPluginSetting(
      updatedDomains.nextConfig,
      "mcp",
      "configFile",
      "./custom-mcp.json",
    );

    await saveCliPluginsConfig(pluginsYamlPath, updatedMcp.nextConfig);
    const loaded = await loadCliPluginsConfig(pluginsYamlPath, defaults);
    expect(loaded.existsOnDisk).toBe(true);
    expect(loaded.config.plugins.map((entry) => entry.id)).toEqual(["mcp", "ds-web-tools"]);
    const dsEntry = loaded.config.plugins.find((entry) => entry.id === "ds-web-tools");
    expect(dsEntry?.enabled).toBe(false);
    if (dsEntry?.id === "ds-web-tools") {
      expect(dsEntry.config.conflictPolicy).toBe("force_plugin");
      expect(dsEntry.config.localization).toBe("zh-CN");
      expect(dsEntry.config.allowedDomains).toEqual(["example.com", "*.github.com"]);
    }
    expect(resolvePluginConfigPath("./custom-mcp.json", pluginsYamlPath)).toBe(
      path.join(root, "custom-mcp.json"),
    );

    const clearedDomains = updateCliPluginSetting(
      loaded.config,
      "ds-web-tools",
      "allowedDomains",
      "clear",
    );
    const clearedDs = clearedDomains.nextConfig.plugins.find(
      (entry) => entry.id === "ds-web-tools",
    );
    if (clearedDs?.id === "ds-web-tools") {
      expect(clearedDs.config.allowedDomains).toBeUndefined();
    }

    const customOrder = parseCliPluginsYaml(
      [
        "plugins:",
        "  - id: ds-web-tools",
        "    enabled: true",
        "    config:",
        "      conflictPolicy: force_plugin",
      ].join("\n"),
      defaults,
    );
    expect(customOrder.plugins.map((entry) => entry.id)).toEqual(["ds-web-tools", "mcp"]);

    const legacyBrowserSkipped = parseCliPluginsYaml(
      [
        "plugins:",
        "  - id: browser",
        "    enabled: false",
        "    config:",
        "      defaultMode: headed",
        "  - id: mcp",
        "    enabled: true",
        "    config:",
        "      configFile: ./legacy-mcp.json",
      ].join("\n"),
      defaults,
    );
    expect(legacyBrowserSkipped.plugins.map((entry) => entry.id)).toEqual(["mcp", "ds-web-tools"]);
    const migratedMcp = legacyBrowserSkipped.plugins.find((entry) => entry.id === "mcp");
    if (migratedMcp?.id === "mcp") {
      expect(migratedMcp.config.configFile).toBe("./legacy-mcp.json");
    }

    expect(() =>
      parseCliPluginsYaml("plugins:\n  - id: unknown_plugin\n    enabled: true\n", defaults),
    ).toThrow(/Invalid plugins\[0\]\.id/);
    expect(() =>
      parseCliPluginsYaml("plugins:\n  - id: ds-web-tools\n    config:\n      badKey: 1\n", defaults),
    ).toThrow(/Unknown key "badKey"/);
    expect(() =>
      updateCliPluginSetting(defaults, "ds-web-tools", "conflictPolicy", "invalid"),
    ).toThrow(/conflictPolicy/);
  });

  test("buildSharedPathPolicy 精确保护 mind 受管文件与根目录，同时放行同级 downloads 目录移动整理", async () => {
    const root = await makeTempDir();
    const amadeusHome = path.join(root, ".amadeus");
    const dataDir = path.join(root, ".agent-data");
    const pluginsConfig: CliPluginsConfig = {
      plugins: [
        {
          id: "mind",
          enabled: true,
          config: {
            dataDir: amadeusHome,
            injectSoul: true,
            injectMemory: true,
            autoDaydream: true,
            indexExternalSessions: false,
          },
        },
        {
          id: "mcp",
          enabled: true,
          config: { configFile: "./mcp.json" },
        },
      ],
    };

    const { pathPolicy } = buildSharedPathPolicy(
      {
        pluginsConfigPath: path.join(dataDir, "plugins.yaml"),
        mcpConfigPath: path.join(dataDir, "mcp.json"),
        mcpTokenPath: path.join(root, "secrets", "mcp-auth.json"),
        dataDir,
        mindDefaults: {
          enabled: true,
          config: {
            dataDir: amadeusHome,
            injectSoul: true,
            injectMemory: true,
            autoDaydream: true,
            indexExternalSessions: false,
          },
        },
      },
      pluginsConfig,
    );

    expect(evaluatePathAccess(path.join(amadeusHome, "SOUL.md"), "write", pathPolicy).decision).toBe(
      "deny",
    );
    expect(evaluatePathAccess(path.join(amadeusHome, "MEMORY.md"), "write", pathPolicy).decision).toBe(
      "deny",
    );
    expect(
      evaluatePathAccess(path.join(amadeusHome, "topics", "notes.md"), "write", pathPolicy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(amadeusHome, "runtime", "history.sqlite"), "write", pathPolicy)
        .decision,
    ).toBe("deny");
    expect(evaluatePathAccess(amadeusHome, "write", pathPolicy).decision).toBe("deny");
    expect(
      evaluatePathAccess(path.join(amadeusHome, "downloads", "report.pdf"), "write", pathPolicy)
        .decision,
    ).toBe("allow");
    expect(
      evaluatePathAccess(path.join(dataDir, "sessions", "main", "seg-0001.jsonl"), "read", pathPolicy)
        .decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(dataDir, "tui", "history.json"), "read", pathPolicy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(dataDir, "mcp.json"), "read", pathPolicy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(dataDir, "plugins.yaml"), "read", pathPolicy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(
        path.join(dataDir, "browser-profile", "Default", "Local Storage", "leveldb", "state.ldb"),
        "read",
        pathPolicy,
      ).decision,
    ).toBe("deny");

    expect(
      sanitizeTerminalText(
        "ok \x9d0;title\x9c\x90dcs-payload\x9c\u202eevil\u202c \x1b[31mred\x1b[0m",
        64,
      ),
    ).toBe("ok evil red");
    expect(sanitizeTerminalText("a😀b😀c", 3)).toBe("a😀…");

    const customOauthPath = path.join(amadeusHome, "downloads", "custom-oauth.json");
    const customTokenPolicy = buildSharedPathPolicy(
      {
        pluginsConfigPath: path.join(dataDir, "plugins.yaml"),
        mcpConfigPath: path.join(dataDir, "mcp.json"),
        mcpTokenPath: customOauthPath,
        dataDir,
        mindDefaults: {
          enabled: true,
          config: {
            dataDir: amadeusHome,
            injectSoul: true,
            injectMemory: true,
            autoDaydream: true,
            indexExternalSessions: false,
          },
        },
      },
      pluginsConfig,
    ).pathPolicy;
    expect(evaluatePathAccess(customOauthPath, "read", customTokenPolicy).decision).toBe("deny");
    expect(evaluatePathAccess(`${customOauthPath}.lock`, "read", customTokenPolicy).decision).toBe(
      "deny",
    );
    expect(
      evaluatePathAccess(`${customOauthPath}.999.deadbeef.tmp`, "read", customTokenPolicy).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess(path.join(amadeusHome, "downloads", "report.pdf"), "write", customTokenPolicy)
        .decision,
    ).toBe("allow");
  });

  test("resolveCliDataDir 未显式指定时默认收口到 ~/.amadeus，显式传参或环境变量走指定目录", () => {
    const fakeHome = path.resolve("C:\\Users\\demo");
    expect(resolveCliDataDir(undefined, {}, fakeHome)).toEqual({
      dataDir: path.join(fakeHome, ".amadeus"),
      isCustomDataDir: false,
    });
    const envDir = path.resolve("C:\\tmp\\env-data");
    expect(resolveCliDataDir(undefined, { AMADEUS_DATA_DIR: envDir }, fakeHome)).toEqual({
      dataDir: envDir,
      isCustomDataDir: true,
    });
    const cliDir = path.resolve("C:\\tmp\\cli-data");
    expect(resolveCliDataDir(cliDir, { AMADEUS_DATA_DIR: envDir }, fakeHome)).toEqual({
      dataDir: cliDir,
      isCustomDataDir: true,
    });
  });
});

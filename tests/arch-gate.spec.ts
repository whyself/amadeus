import { describe, expect, test } from "bun:test";
import { checkSourceArchitecture } from "../scripts/verify-arch.ts";

describe("verify-arch 代码门禁自证", () => {
  test("拦截 as unknown 偷渡，放行合法的 : unknown 声明", () => {
    const bad = checkSourceArchitecture("src/a.ts", `const x = raw as unknown as Foo;`);
    const good = checkSourceArchitecture("src/a.ts", `const x: unknown = JSON.parse(raw);`);
    expect(bad.some((v) => v.rule === "no-unknown-cast")).toBe(true);
    expect(good).toHaveLength(0);
  });

  test("拦截子进程开启 shell: true", () => {
    const res = checkSourceArchitecture("src/a.ts", `spawn("bun", ["run"], { shell: true });`);
    expect(res.some((v) => v.rule === "no-shell-spawn")).toBe(true);
  });

  test("拦截直启通用 Shell 与绝对路径绕过，放行直启 bun", () => {
    const ps = checkSourceArchitecture("src/a.ts", `Bun.spawn(["powershell", "-Command", "dir"]);`);
    const absCmd = checkSourceArchitecture(
      "src/b.ts",
      `spawn("C:\\\\Windows\\\\System32\\\\cmd.exe", ["/c", "dir"]);`,
    );
    const safeBun = checkSourceArchitecture("src/c.ts", `Bun.spawn(["bun", "run", "a.ts"]);`);
    expect(ps.some((v) => v.rule === "no-generic-shell")).toBe(true);
    expect(absCmd.some((v) => v.rule === "no-generic-shell")).toBe(true);
    expect(safeBun).toHaveLength(0);
  });

  test("拦截向主脑注册通用 Shell 工具", () => {
    const res = checkSourceArchitecture(
      "src/a.ts",
      `api.registerTool({ name: "bash", execute: async () => "" });`,
    );
    expect(res.some((v) => v.rule === "no-generic-shell-tool")).toBe(true);
  });

  test("拦截核心模块反向导入插件或顶层聚合出口，放行顶层 index.ts 导出插件", () => {
    const staticImport = checkSourceArchitecture(
      "src/host/session-host.ts",
      `import { createMcpPlugin } from "../plugins/mcp/plugin.ts";`,
    );
    const dynamicImport = checkSourceArchitecture(
      "src/runtime/bridge.ts",
      `const mod = await import("../plugins/browser/plugin.ts");`,
    );
    const reExport = checkSourceArchitecture(
      "src/core/agent-loop.ts",
      `export * from "../plugins/mcp/types.ts";`,
    );
    const viaBarrel = checkSourceArchitecture(
      "src/host/commands.ts",
      `import { createBrowserPlugin } from "../index.ts";`,
    );
    const rootBarrel = checkSourceArchitecture(
      "src/index.ts",
      `export { createMcpPlugin } from "./plugins/mcp/plugin.ts";`,
    );

    expect(staticImport.some((v) => v.rule === "no-core-import-plugin")).toBe(true);
    expect(dynamicImport.some((v) => v.rule === "no-core-import-plugin")).toBe(true);
    expect(reExport.some((v) => v.rule === "no-core-import-plugin")).toBe(true);
    expect(viaBarrel.some((v) => v.rule === "no-core-import-plugin")).toBe(true);
    expect(rootBarrel).toHaveLength(0);
  });

  test("拦截插件之间直接互引或经顶层出口绕过，放行同插件内部与依赖内核", () => {
    const crossStatic = checkSourceArchitecture(
      "src/plugins/browser/plugin.ts",
      `import { McpClientManager } from "../mcp/manager.ts";`,
    );
    const crossRequire = checkSourceArchitecture(
      "src/plugins/mcp/plugin.ts",
      `const b = require("../browser");`,
    );
    const crossViaBarrel = checkSourceArchitecture(
      "src/plugins/browser/plugin.ts",
      `import { createMcpPlugin } from "../../index.ts";`,
    );
    const samePlugin = checkSourceArchitecture(
      "src/plugins/mcp/plugin.ts",
      `import { McpClientManager } from "./manager.ts";`,
    );
    const importCore = checkSourceArchitecture(
      "src/plugins/browser/plugin.ts",
      `import type { HostPlugin } from "../../host/types.ts";`,
    );

    expect(crossStatic.some((v) => v.rule === "no-cross-plugin-import")).toBe(true);
    expect(crossRequire.some((v) => v.rule === "no-cross-plugin-import")).toBe(true);
    expect(crossViaBarrel.some((v) => v.rule === "no-cross-plugin-import")).toBe(true);
    expect(samePlugin).toHaveLength(0);
    expect(importCore).toHaveLength(0);
  });
});

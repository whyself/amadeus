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
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { completeCliInput, extractAtAttachments } from "../scripts/chat.ts";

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
});

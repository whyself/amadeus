import { describe, expect, test } from "bun:test";
import { validateArchDoc } from "../scripts/verify-arch-docs.ts";

const REPO_ROOT = process.cwd();

const VALID_DOC = `---
date: 2026-11-20
code:
  - src/index.ts
---

# Sample Module

## 是什么
说明该模块的核心职责与边界。

## 与其他架构的关系
说明与相邻模块的依赖方向和协作接口。

## 曾经否决的方案
说明评估后放弃的替代方案及原因。
`;

describe("verify-arch-docs 机械门禁自证", () => {
  test("合法架构文档必须通过（多行与行内 code 均支持）", () => {
    expect(validateArchDoc("docs/architecture/sample-module.md", VALID_DOC, REPO_ROOT)).toHaveLength(0);

    const inlineCodeDoc = VALID_DOC.replace("code:\n  - src/index.ts", "code: [src/index.ts]");
    expect(validateArchDoc("docs/architecture/sample-module.md", inlineCodeDoc, REPO_ROOT)).toHaveLength(0);
  });

  test("缺少一级标题、标题带括号后缀或与文件名不一致必须拦截", () => {
    const noTitle = VALID_DOC.replace("# Sample Module\n", "");
    expect(
      validateArchDoc("docs/architecture/sample-module.md", noTitle, REPO_ROOT).some(
        (v) => v.rule === "title-missing",
      ),
    ).toBe(true);

    const withParen = VALID_DOC.replace("# Sample Module", "# Sample Module（示例）");
    expect(
      validateArchDoc("docs/architecture/sample-module.md", withParen, REPO_ROOT).some(
        (v) => v.rule === "title-filename-mismatch",
      ),
    ).toBe(true);

    expect(
      validateArchDoc("docs/architecture/other-name.md", VALID_DOC, REPO_ROOT).some(
        (v) => v.rule === "title-filename-mismatch",
      ),
    ).toBe(true);
  });

  test("缺少 Frontmatter 必须拦截", () => {
    const res = validateArchDoc("docs/architecture/bad.md", "# 标题\n\n## 是什么\n内容\n", REPO_ROOT);
    expect(res.some((v) => v.rule === "frontmatter-required")).toBe(true);
  });

  test("缺少 date 或日期非法必须拦截", () => {
    const noDate = VALID_DOC.replace("date: 2026-11-20\n", "");
    const badDate = VALID_DOC.replace("date: 2026-11-20", "date: 2026-02-31");
    expect(validateArchDoc("docs/architecture/no-date.md", noDate, REPO_ROOT).some((v) => v.rule === "meta-date-required")).toBe(true);
    expect(validateArchDoc("docs/architecture/bad-date.md", badDate, REPO_ROOT).some((v) => v.rule === "meta-date-invalid")).toBe(true);
  });

  test("缺少 code 或路径不存在必须拦截", () => {
    const noCode = VALID_DOC.replace("code:\n  - src/index.ts\n", "");
    const missingCode = VALID_DOC.replace("src/index.ts", "src/does-not-exist.ts");
    expect(validateArchDoc("docs/architecture/no-code.md", noCode, REPO_ROOT).some((v) => v.rule === "meta-code-required")).toBe(true);
    expect(validateArchDoc("docs/architecture/missing.md", missingCode, REPO_ROOT).some((v) => v.rule === "meta-code-missing")).toBe(true);
  });

  test("缺少必填章节或章节正文为空必须拦截", () => {
    const missingSection = VALID_DOC.replace("## 曾经否决的方案\n说明评估后放弃的替代方案及原因。\n", "");
    const emptySection = VALID_DOC.replace("说明评估后放弃的替代方案及原因。\n", "");
    const emptyFenceSection = VALID_DOC.replace("说明评估后放弃的替代方案及原因。\n", "```\n```\n");
    const scalarCode = VALID_DOC.replace("code:\n  - src/index.ts\n", "code: src/index.ts\n");
    expect(validateArchDoc("docs/architecture/no-sec.md", missingSection, REPO_ROOT).some((v) => v.rule === "section-missing")).toBe(true);
    expect(validateArchDoc("docs/architecture/empty-sec.md", emptySection, REPO_ROOT).some((v) => v.rule === "section-empty")).toBe(true);
    expect(validateArchDoc("docs/architecture/empty-fence.md", emptyFenceSection, REPO_ROOT).some((v) => v.rule === "section-empty")).toBe(true);
    expect(validateArchDoc("docs/architecture/scalar-code.md", scalarCode, REPO_ROOT).some((v) => v.rule === "meta-code-required")).toBe(true);
  });
});

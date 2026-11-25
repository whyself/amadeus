import { Glob } from "bun";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface ArchDocViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
}

const REQUIRED_SECTIONS = [
  "是什么",
  "与其他架构的关系",
  "曾经否决的方案",
] as const;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeHeadingToSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface ParsedFrontmatter {
  date?: { value: string; line: number };
  code: Array<{ value: string; line: number }>;
  hasCodeKey: boolean;
  bodyStartLine: number;
}

function parseFrontmatter(lines: string[]): ParsedFrontmatter | null {
  if (lines[0]?.trim() !== "---") return null;

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return null;

  const result: ParsedFrontmatter = {
    code: [],
    hasCodeKey: false,
    bodyStartLine: endIdx + 1,
  };

  let inCodeList = false;

  for (let i = 1; i < endIdx; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    const lineNo = i + 1;

    if (!trimmed || trimmed.startsWith("#")) continue;

    if (inCodeList) {
      if (trimmed.startsWith("- ")) {
        const item = stripQuotes(trimmed.slice(2));
        if (item) result.code.push({ value: item, line: lineNo });
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(trimmed)) {
        inCodeList = false;
      } else {
        continue;
      }
    }

    const kvMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kvMatch) continue;

    const key = kvMatch[1];
    const rest = (kvMatch[2] ?? "").trim();

    if (key === "date") {
      result.date = { value: stripQuotes(rest), line: lineNo };
    } else if (key === "code") {
      result.hasCodeKey = true;
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(",")) {
            const item = stripQuotes(part);
            if (item) result.code.push({ value: item, line: lineNo });
          }
        }
      } else if (!rest) {
        inCodeList = true;
      }
    }
  }

  return result;
}

export function validateArchDoc(
  relPath: string,
  content: string,
  repoRoot: string,
): ArchDocViolation[] {
  const normalized = relPath.replaceAll("\\", "/");
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  const violations: ArchDocViolation[] = [];

  const fm = parseFrontmatter(lines);
  if (!fm) {
    violations.push({
      file: normalized,
      line: 1,
      rule: "frontmatter-required",
      message: "缺少开头 YAML Frontmatter（需以 --- 包裹并声明 date 与 code）。",
    });
    return violations;
  }

  if (!fm.date || !fm.date.value) {
    violations.push({
      file: normalized,
      line: 1,
      rule: "meta-date-required",
      message: "开头元数据缺少 date 字段；请按 YYYY-MM-DD 格式填写文档日期。",
    });
  } else if (!isValidIsoDate(fm.date.value)) {
    violations.push({
      file: normalized,
      line: fm.date.line,
      rule: "meta-date-invalid",
      message: `date "${fm.date.value}" 格式非法；请使用有效日期 YYYY-MM-DD。`,
    });
  }

  if (!fm.hasCodeKey || fm.code.length === 0) {
    violations.push({
      file: normalized,
      line: 1,
      rule: "meta-code-required",
      message: "开头元数据缺少非空的 code 列表；请填写至少一个相关源码路径。",
    });
  } else {
    const resolvedRoot = path.resolve(repoRoot);
    for (const entry of fm.code) {
      const target = path.resolve(resolvedRoot, entry.value);
      const rel = path.relative(resolvedRoot, target);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        violations.push({
          file: normalized,
          line: entry.line,
          rule: "meta-code-outside-repo",
          message: `code 路径 "${entry.value}" 超出仓库根目录，请填写仓库内相对路径。`,
        });
      } else if (!existsSync(target)) {
        violations.push({
          file: normalized,
          line: entry.line,
          rule: "meta-code-missing",
          message: `code 路径 "${entry.value}" 在仓库中不存在；请修正路径或更新已移动的代码引用。`,
        });
      }
    }
  }

  const sections = new Map<string, { line: number; hasContent: boolean }>();
  let firstH1: { text: string; line: number } | null = null;
  let currentSection: string | null = null;
  let inFence = false;

  for (let i = fm.bodyStartLine; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }

    if (!inFence && /^#\s+/.test(trimmed)) {
      if (!firstH1) {
        firstH1 = { text: trimmed.replace(/^#\s+/, "").trim(), line: i + 1 };
      }
      continue;
    }

    if (!inFence && /^##\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^##\s+/, "").trim();
      currentSection = heading;
      if (!sections.has(heading)) {
        sections.set(heading, { line: i + 1, hasContent: false });
      }
      continue;
    }

    if (currentSection && trimmed.length > 0) {
      const sec = sections.get(currentSection);
      if (sec) sec.hasContent = true;
    }
  }

  const expectedSlug = path.basename(normalized, path.extname(normalized)).toLowerCase();
  if (!firstH1 || firstH1.text.length === 0) {
    violations.push({
      file: normalized,
      line: fm.bodyStartLine + 1,
      rule: "title-missing",
      message: `缺少一级标题 "# ..."；主标题需与文件名 "${expectedSlug}" 保持一致。`,
    });
  } else {
    const actualSlug = normalizeHeadingToSlug(firstH1.text);
    if (actualSlug !== expectedSlug) {
      violations.push({
        file: normalized,
        line: firstH1.line,
        rule: "title-filename-mismatch",
        message: `一级标题 "${firstH1.text}"（规范化为 "${actualSlug}"）与文件名 "${expectedSlug}" 不一致。`,
      });
    }
  }

  for (const required of REQUIRED_SECTIONS) {
    const found = sections.get(required);
    if (!found) {
      violations.push({
        file: normalized,
        line: fm.bodyStartLine + 1,
        rule: "section-missing",
        message: `缺少必填章节 "## ${required}"；请补齐该二级标题与内容。`,
      });
    } else if (!found.hasContent) {
      violations.push({
        file: normalized,
        line: found.line,
        rule: "section-empty",
        message: `章节 "## ${required}" 正文为空；请填写具体说明。`,
      });
    }
  }

  return violations;
}

if (import.meta.main) {
  const repoRoot = process.cwd();
  const archDir = path.join(repoRoot, "docs", "architecture");

  if (!existsSync(archDir)) {
    console.error("[arch-docs] 目录 docs/architecture/ 不存在。");
    process.exit(1);
  }

  const patterns = ["docs/architecture/**/*.md", "docs/plugins/**/*.md"];
  const files = patterns
    .flatMap((pattern) => [...new Glob(pattern).scanSync({ cwd: repoRoot })])
    .filter((f) => path.basename(f).toLowerCase() !== "agents.md");

  if (files.length === 0) {
    console.log("[arch-docs] 通过: docs/architecture/ 与 docs/plugins/ 暂无架构文档（0 篇）。");
    process.exit(0);
  }

  const allViolations = files.flatMap((file) =>
    validateArchDoc(file, readFileSync(path.resolve(repoRoot, file), "utf8"), repoRoot),
  );

  for (const v of allViolations) {
    console.error(`${v.file}:${v.line}: [${v.rule}] ${v.message}`);
  }

  if (allViolations.length > 0) {
    console.error(`[arch-docs] 失败: 共发现 ${allViolations.length} 处架构文档规范违规。`);
    process.exit(1);
  }

  console.log(`[arch-docs] 通过: 已校验 ${files.length} 篇核心架构文档。`);
}

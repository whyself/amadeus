import { Glob } from "bun";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import type { Expression, PrivateIdentifier, SpreadElement } from "oxc-parser";

export interface GateViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
}

const FORBIDDEN_SHELLS = new Set([
  "bash",
  "sh",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "cmd.exe",
]);

const SPAWN_CALLEES = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
]);

const CORE_MODULE_DIRS = new Set([
  "core",
  "session",
  "providers",
  "runtime",
  "context",
  "host",
]);

function getCoreModuleDir(relPath: string): string | null {
  const match = /^src\/([^/]+)\//.exec(relPath);
  const dir = match?.[1];
  return dir && CORE_MODULE_DIRS.has(dir) ? dir : null;
}

function isInsidePlugins(relPath: string): boolean {
  return relPath === "src/plugins" || relPath.startsWith("src/plugins/");
}

function isRootBarrel(relPath: string): boolean {
  return relPath === "src/index.ts" || relPath === "src/index" || relPath === "src";
}

function getPluginDirectory(relPath: string): string | null {
  const nestedMatch = /^src\/plugins\/([^/]+)\//.exec(relPath);
  if (nestedMatch?.[1]) return nestedMatch[1];
  const bareMatch = /^src\/plugins\/([^/.]+)$/.exec(relPath);
  return bareMatch?.[1] ?? null;
}

function resolveRelativeTarget(sourceRelPath: string, rawSpecifier: string): string | null {
  const specifier = rawSpecifier.replaceAll("\\", "/");
  if (!specifier.startsWith(".")) return null;
  const sourceDir = path.posix.dirname(sourceRelPath);
  return path.posix.normalize(path.posix.join(sourceDir, specifier));
}

function isForbiddenShell(raw: string): boolean {
  const firstToken = raw.trim().split(/\s+/)[0] ?? "";
  const base = firstToken.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  return FORBIDDEN_SHELLS.has(base);
}

function getCalleeName(callee: Expression): string | null {
  if (callee.type === "Identifier") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
  ) {
    return callee.property.name;
  }
  return null;
}

function getStaticString(node: Expression | SpreadElement | PrivateIdentifier | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function lineAtOffset(sourceText: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < sourceText.length; i++) {
    if (sourceText.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function checkSourceArchitecture(
  relPath: string,
  sourceText: string,
): GateViolation[] {
  const normalized = relPath.replaceAll("\\", "/");
  const parsed = parseSync(normalized, sourceText);
  const violations: GateViolation[] = [];

  const report = (offset: number, rule: string, message: string): void => {
    violations.push({
      file: normalized,
      line: lineAtOffset(sourceText, offset),
      rule,
      message,
    });
  };

  const sourceCoreDir = getCoreModuleDir(normalized);
  const sourcePluginDir = /^src\/plugins\/([^/]+)\//.exec(normalized)?.[1] ?? null;

  const checkDependencyBoundary = (offset: number, specifier: string): void => {
    const targetPath = resolveRelativeTarget(normalized, specifier);
    if (!targetPath) return;

    if (sourceCoreDir) {
      if (isInsidePlugins(targetPath)) {
        report(
          offset,
          "no-core-import-plugin",
          `核心模块 "src/${sourceCoreDir}/" 严禁反向导入插件 "${targetPath}"；请通过 SessionHost 抽象接口倒置依赖。`,
        );
        return;
      }
      if (isRootBarrel(targetPath)) {
        report(
          offset,
          "no-core-import-plugin",
          `核心模块 "src/${sourceCoreDir}/" 严禁导入顶层聚合出口 "${targetPath}"，以免间接引入插件实现。`,
        );
        return;
      }
    }

    if (sourcePluginDir) {
      const targetPluginDir = getPluginDirectory(targetPath);
      if (targetPluginDir && targetPluginDir !== sourcePluginDir) {
        report(
          offset,
          "no-cross-plugin-import",
          `插件 "${sourcePluginDir}" 严禁直接导入另一插件 "${targetPluginDir}"（"${targetPath}"）；跨插件协作请通过 SessionHost 的 plugin_event 与 listPlugins() 完成。`,
        );
        return;
      }
      if (isRootBarrel(targetPath)) {
        report(
          offset,
          "no-cross-plugin-import",
          `插件 "${sourcePluginDir}" 严禁导入顶层聚合出口 "${targetPath}"，以免绕过跨插件隔离边界。`,
        );
      }
    }
  };

  const visitor = new Visitor({
    ImportDeclaration(node) {
      checkDependencyBoundary(node.source.start, node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.source) {
        checkDependencyBoundary(node.source.start, node.source.value);
      }
    },
    ExportAllDeclaration(node) {
      checkDependencyBoundary(node.source.start, node.source.value);
    },
    ImportExpression(node) {
      const specifier = getStaticString(node.source);
      if (specifier) {
        checkDependencyBoundary(node.source.start, specifier);
      }
    },
    TSAsExpression(node) {
      if (node.typeAnnotation.type === "TSUnknownKeyword") {
        report(
          node.start,
          "no-unknown-cast",
          "禁止断言为 unknown 绕过类型检查；请显式定义类型或通过运行时校验收窄。",
        );
      }
    },
    TSTypeAssertion(node) {
      if (node.typeAnnotation.type === "TSUnknownKeyword") {
        report(
          node.start,
          "no-unknown-cast",
          "禁止断言为 unknown 绕过类型检查；请显式定义类型或通过运行时校验收窄。",
        );
      }
    },
    Property(node) {
      if (
        !node.computed &&
        node.key.type === "Identifier" &&
        node.key.name === "shell" &&
        node.value.type === "Literal" &&
        node.value.value === true
      ) {
        report(
          node.start,
          "no-shell-spawn",
          "严禁启用 shell: true；子进程必须通过参数数组直接启动受控可执行文件。",
        );
      }
    },
    CallExpression(node) {
      const callee = getCalleeName(node.callee);
      const arg0 = node.arguments[0];
      if (!callee || !arg0) return;

      if (callee === "require") {
        const specifier = getStaticString(arg0);
        if (specifier) {
          checkDependencyBoundary(arg0.start, specifier);
        }
      }

      if (SPAWN_CALLEES.has(callee)) {
        const targetNode = arg0.type === "ArrayExpression" ? arg0.elements[0] : arg0;
        const cmd = getStaticString(targetNode);
        if (cmd && targetNode && isForbiddenShell(cmd)) {
          report(
            targetNode.start,
            "no-generic-shell",
            `禁止通过 ${callee}() 拉起通用 Shell "${cmd}"；请改用受控连接器或交由外部 harness 处理。`,
          );
        }
      }

      if (
        (callee === "registerTool" || callee === "register") &&
        arg0.type === "ObjectExpression"
      ) {
        for (const prop of arg0.properties) {
          if (
            prop.type === "Property" &&
            !prop.computed &&
            prop.key.type === "Identifier" &&
            prop.key.name === "name"
          ) {
            const toolName = getStaticString(prop.value);
            if (toolName && isForbiddenShell(toolName)) {
              report(
                prop.value.start,
                "no-generic-shell-tool",
                `严禁向主脑注册通用 Shell 工具 "${toolName}"。`,
              );
            }
          }
        }
      }
    },
  });

  visitor.visit(parsed.program);
  return violations;
}

if (import.meta.main) {
  const repoRoot = process.cwd();
  const glob = new Glob("src/**/*.{ts,tsx}");
  const files = [...glob.scanSync({ cwd: repoRoot })].filter(
    (f) => !f.endsWith(".d.ts"),
  );

  if (files.length === 0) {
    console.error("[arch-gate] 匹配到 0 个源文件，请检查 src/ 扫描路径。");
    process.exit(1);
  }

  const allViolations = files.flatMap((file) =>
    checkSourceArchitecture(file, readFileSync(path.resolve(repoRoot, file), "utf8")),
  );

  for (const v of allViolations) {
    console.error(`${v.file}:${v.line}: [${v.rule}] ${v.message}`);
  }

  if (allViolations.length > 0) {
    console.error(`[arch-gate] 失败: 共发现 ${allViolations.length} 处代码架构/安全违规。`);
    process.exit(1);
  }

  console.log(`[arch-gate] 通过: 已检查 ${files.length} 个源文件。`);
}

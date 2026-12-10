import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parse } from "vue/compiler-sfc";

// Enforce the migration boundary, rather than duplicating Tag's CSS in every test.
const sources = import.meta.glob<string>("/src/**/*.vue", {
  query: "?raw",
  import: "default",
  eager: true,
});

type TemplateRoot = NonNullable<NonNullable<ReturnType<typeof parse>["descriptor"]["template"]>["ast"]>;
type TemplateNode = TemplateRoot | TemplateRoot["children"][number];

const consumers = Object.entries(sources)
  .filter(([file]) => !file.includes("/components/ui/"))
  .map(([file, source]) => ({ file, ...parse(source, { filename: file }).descriptor }));
const tagNames = new Set(["Tag", "StatusBadge", "CapabilityBadge", "FileTag"]);
const geometryUtility = /(?:^|:)(?:h-|min-h-|max-h-|p[xytrblse]?-|gap(?:-[xy])?-|rounded(?:-|$)|leading-|items-|justify-|text-(?:xs|sm|base|lg|xl|\d+xl|\[\d|\[length:|\[var\(--font-size)|font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)(?:$|!))/;
const geometryProperty = /^(?:height|minHeight|maxHeight|padding(?:Block|Inline|Top|Right|Bottom|Left)?|gap|rowGap|columnGap|fontSize|lineHeight|alignItems|justifyContent|borderRadius)$/;

function isGeometryProperty(property: string) {
  return geometryProperty.test(property.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase()));
}

function styleProperties(expression: string) {
  const properties: string[] = [];
  const parsed = ts.createSourceFile("style.ts", `(${expression})`, ts.ScriptTarget.Latest, true);
  function read(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      if (isGeometryProperty(node.name.text)) properties.push(node.name.text);
    }
    ts.forEachChild(node, read);
  }
  read(parsed);
  return properties;
}

function visit(node: TemplateNode, inspect: (node: TemplateNode) => void) {
  inspect(node);
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (typeof child === "object" && child.type !== 4) visit(child, inspect);
    }
  }
}

function literals(expression: string): string[] {
  const values: string[] = [];
  const parsed = ts.createSourceFile("binding.ts", `(${expression})`, ts.ScriptTarget.Latest, true);
  function read(node: ts.Node) {
    if (ts.isStringLiteralLike(node)) values.push(node.text);
    ts.forEachChild(node, read);
  }
  read(parsed);
  return values;
}

function imports(script: string, file: string) {
  return ts.createSourceFile(file, script, ts.ScriptTarget.Latest, true).statements
    .filter(ts.isImportDeclaration);
}

describe("unified Tag migration boundary", () => {
  it("business components import the canonical primitive instead of the compatibility Badge", () => {
    const violations: string[] = [];
    for (const consumer of consumers) {
      for (const statement of imports(consumer.scriptSetup?.content ?? consumer.script?.content ?? "", consumer.file)) {
        if (ts.isStringLiteral(statement.moduleSpecifier)
          && /(?:^|\/)ui\/badge(?:\/|$)/.test(statement.moduleSpecifier.text)) {
          violations.push(consumer.file);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("consumers leave tag geometry and typography to the primitive", () => {
    const violations: string[] = [];
    let checked = 0;
    for (const consumer of consumers) {
      const ast = consumer.template?.ast;
      if (!ast) continue;
      visit(ast, (node) => {
        if (node.type !== 1 || !tagNames.has(node.tag)) return;
        checked++;
        for (const prop of node.props) {
          const name = prop.type === 6 ? prop.name : prop.arg?.type === 4 ? prop.arg.content : undefined;
          if (name !== "class" && name !== "style") continue;
          const values = prop.type === 6
            ? [prop.value?.content ?? ""]
            : prop.exp?.type === 4 ? literals(prop.exp.content) : [];
          const invalid = name === "class"
            ? values.flatMap((value) => value.split(/\s+/).filter((utility) => geometryUtility.test(utility.replace(/^!|!$/g, ""))))
            : prop.type === 6
              ? (prop.value?.content ?? "").split(";").map((declaration) => declaration.split(":")[0]?.trim() ?? "").filter(isGeometryProperty)
              : prop.exp?.type === 4 ? styleProperties(prop.exp.content) : [];
          if (invalid.length) violations.push(`${consumer.file}:${node.loc.start.line} ${invalid.join(" ")}`);
        }
      });
    }
    expect(checked).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it("Tag icons use the icon slot instead of the label line box", () => {
    const violations: string[] = [];
    for (const consumer of consumers) {
      const ast = consumer.template?.ast;
      if (!ast) continue;
      const iconNames = new Set(["svg", "img", "FileIcon", "FileLabel"]);
      for (const statement of imports(consumer.scriptSetup?.content ?? consumer.script?.content ?? "", consumer.file)) {
        if (!ts.isStringLiteral(statement.moduleSpecifier)
          || !/^(?:@lucide\/vue|@tabler\/icons-vue)$/.test(statement.moduleSpecifier.text)) continue;
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) iconNames.add(element.name.text);
        }
      }
      visit(ast, (node) => {
        if (node.type !== 1 || node.tag !== "Tag") return;
        function inspectLabel(child: TemplateNode) {
          if (child.type === 1) {
            const slot = child.props.find((prop) => prop.type === 7 && prop.name === "slot");
            if (slot?.type === 7 && slot.arg?.type === 4 && slot.arg.content !== "default") return;
            if (iconNames.has(child.tag) || /Icon$/.test(child.tag)) {
              violations.push(`${consumer.file}:${child.loc.start.line} ${child.tag}`);
            }
          }
          if ("children" in child && Array.isArray(child.children)) {
            for (const nested of child.children) {
              if (typeof nested === "object" && nested.type !== 4) inspectLabel(nested);
            }
          }
        }
        for (const child of node.children) inspectLabel(child);
      });
    }
    expect(violations).toEqual([]);
  });
});

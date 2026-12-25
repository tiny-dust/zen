import { describe, expect, it } from "vitest";
import { hasPlanBody, PlanRouteStream, planRouteInstruction } from "./plan-routing";
import { gatePlanPhase } from "./session-mode";

function collect(chunks: string[]) {
  const stream = new PlanRouteStream();
  const body = chunks.map(chunk => stream.push(chunk)).join("");
  const { text, choice } = stream.finish();
  return { text: body + text, choice };
}

describe("planRouteInstruction", () => {
  it("只列宿主允许的选项，无选项时不注入", () => {
    expect(planRouteInstruction([])).toBe("");
    const prompt = planRouteInstruction(["V", "T"]);
    expect(prompt.match(/\[\[.\]\]/g)).toEqual(["[[V]]", "[[T]]"]);
    expect(prompt).toContain("独立并行");
    expect(prompt).toContain("token");
  });
});

describe("PlanRouteStream", () => {
  it.each(["V", "T", "O", "D", "S"])("任意分块都能剥离末行 %s，保留原计划", choice => {
    const body = "目标\n\n1. 读 src/foo.ts。\r\n2. 验证 🧪";
    for (const newline of ["\n", "\r\n"]) {
      for (const suffix of ["", newline]) {
        const raw = body + newline + "[[" + choice + "]]" + suffix;
        const expected = { text: body, choice };
        expect(collect(raw.split(""))).toEqual(expected);
        for (let i = 0; i <= raw.length; i++) {
          expect(collect([raw.slice(0, i), raw.slice(i)])).toEqual(expected);
        }
      }
    }
  });

  it.each(["普通计划", "引用[[T]]", "步骤\n[[V]]\n继续说明", "步骤\n[[X]]", "步骤\n[[S]",
    "步骤\n[[D]] 备注", "步骤\n [[D]]", "步骤\n[[D]][[T]]", "步骤\n[[o]]", "步骤\r\n"])(
    "无合规末行时保留正文 %j", raw => {
      expect(collect(raw.split(""))).toEqual({ text: raw, choice: undefined });
    },
  );

  it("出现多个独立标记时不路由", () => {
    for (const text of ["步骤\n[[O]]\n[[T]]", "步骤\n[[T]]\n[[T]]", "步骤\n[[X]]\n[[V]]"]) {
      expect(collect(text.split("")).choice).toBeUndefined();
      expect(collect([text]).choice).toBeUndefined();
    }
  });

  it("仅含标记时不能绕过空计划检查", () => {
    for (const raw of ["[[V]]", "  \r\n[[S]]\r\n", "\n[[O]]", " [[T]]  ", "[[ S ]]",
      "[[X]]", "[[T]]\n[[D]]", "[[O]][[T]]", "\t[[T]]\n  [[V]]\t"]) {
      const { text, choice } = collect(raw.split(""));
      expect(choice).toBeUndefined();
      expect(hasPlanBody(text)).toBe(false);
      expect(gatePlanPhase({ ok: true, text: hasPlanBody(text) ? text : "", doneReason: "stop" })).toMatchObject({
        ok: false, code: "plan_empty",
      });
    }
    expect(hasPlanBody("修改 [[X]] 字段。")).toBe(true);
  });

  it("普通正文立即转发，工具事件前可冲刷候选尾部，跨事件不拼接", () => {
    const stream = new PlanRouteStream();
    expect(stream.push("读文件")).toBe("读文件");
    expect(stream.push("\n[[")).toBe("");
    expect(stream.flush()).toBe("\n[[");
    expect(stream.push("T]]")).toBe("T]]");
    expect(stream.finish()).toEqual({ text: "" });
  });
});

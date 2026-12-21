import { describe, expect, it } from "vitest";
import { Validator } from "./validator";

describe("Validator", () => {
  it("permits explicitly empty required strings without allowing missing or mistyped fields", async () => {
    const validator = new Validator();
    const schema = { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 0 } } };
    expect((await validator.validate('{"name":""}', schema)).valid).toBe(true);
    expect((await validator.validate('{}', schema)).valid).toBe(false);
    expect((await validator.validate('{"name":null}', schema)).valid).toBe(false);
    expect((await validator.validate('{"name":12}', schema)).valid).toBe(false);
  });

  it("reports parse errors for non-JSON output", async () => {
    const validator = new Validator();
    const result = await validator.validate("not json", {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors?.[0].code).toBe("E210_MODEL_OUTPUT_PARSE_FAILED");
  });

  it("validates nested required fields, enum, min/max and additionalProperties", async () => {
    const validator = new Validator();
    const schema = {
      type: "object",
      required: ["items", "status", "score"],
      additionalProperties: false,
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 1,
          items: {
            type: "object",
            required: ["name"],
            additionalProperties: false,
            properties: {
              name: { type: "string" },
            },
          },
        },
        status: { type: "string", enum: ["draft", "final"] },
        score: { type: "number", minimum: 0, maximum: 1 },
      },
    };

    const result = await validator.validate(
      JSON.stringify({
        items: [{ extra: true }],
        status: "unknown",
        score: 2,
        unexpected: true,
      }),
      schema,
    );

    expect(result.valid).toBe(false);
    const locations = result.errors?.map((error) => error.location) ?? [];
    expect(locations).toContain("/items/0/name");
    expect(locations).toContain("/items/0/extra");
    expect(locations).toContain("/status");
    expect(locations).toContain("/score");
    expect(locations).toContain("/unexpected");
  });

  it("keeps required string fields non-empty", async () => {
    const validator = new Validator();
    const result = await validator.validate(
      JSON.stringify({ name: "   " }),
      {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
        },
      },
    );

    expect(result.valid).toBe(false);
    expect(result.errors?.[0].location).toBe("/name");
  });

  it("解析多个代码块时会跳过非 JSON 代码块并使用后续 JSON", async () => {
    const validator = new Validator();
    const result = await validator.validate(
      [
        "先给出一个示例：",
        "```text",
        "not json",
        "```",
        "再给出最终结果：",
        "```",
        "{\"name\":\"有效结果\"}",
        "```",
      ].join("\n"),
      {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
        },
      },
    );

    expect(result.valid).toBe(true);
    expect(result.data).toEqual({ name: "有效结果" });
  });

  it("拦截模型坍缩产生的纯占位符输出，并穿透 anyOf 与字符串数组", async () => {
    const validator = new Validator();
    const schema = {
      type: "object",
      required: ["sub_domains", "boundaries"],
      properties: {
        sub_domains: {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                required: ["name", "description"],
                properties: {
                  name: { type: "string" },
                  description: { type: "string" },
                },
              },
              {
                type: "object",
                required: ["classification_basis", "name", "description"],
                properties: {
                  classification_basis: { type: "string" },
                  name: { type: "string" },
                  description: { type: "string" },
                },
              },
            ],
          },
        },
        boundaries: {
          type: "array",
          items: { type: "string" },
        },
      },
    };

    const collapsed = await validator.validate(
      JSON.stringify({
        sub_domains: [
          {
            classification_basis: "按研究对象",
            name: "形而上学 (Metaphysics)",
            description: "...",
          },
          {
            classification_basis: "   ",
            name: "认识论 (Epistemology)",
            description: "……",
          },
        ],
        boundaries: ["---", ""],
      }),
      schema,
    );

    expect(collapsed.valid).toBe(false);
    const locations = collapsed.errors?.map((error) => error.location) ?? [];
    expect(locations).toContain("/sub_domains/0/description");
    expect(locations).toContain("/sub_domains/1/classification_basis");
    expect(locations).toContain("/sub_domains/1/description");
    expect(locations).toContain("/boundaries/0");
    expect(locations).toContain("/boundaries/1");
    expect(collapsed.errors?.every((error) => error.code === "E211_MODEL_SCHEMA_VIOLATION")).toBe(true);
  });

  it("不误杀合法简短内容、数学符号、明确占位词或行内省略号", async () => {
    const validator = new Validator();
    const schema = {
      type: "object",
      required: ["symbol", "fallback", "range", "items"],
      properties: {
        symbol: { type: "string" },
        fallback: { type: "string" },
        range: { type: "string" },
        items: { type: "array", items: { type: "string" } },
      },
    };

    const result = await validator.validate(
      JSON.stringify({
        symbol: "Q",
        fallback: "不适用",
        range: "1...n 与待核实",
        items: ["待核实", "$x = 0$", "C++"],
      }),
      schema,
    );

    expect(result.valid).toBe(true);
  });
});

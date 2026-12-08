import { describe, expect, it } from "vitest";
import { parseDsmlToolCalls } from "../src/index.js";

const ZERO_WIDTH = "\u200B";
const BAR = "\uFF5C";

function openTag(name: string): string {
  return `<${ZERO_WIDTH}${BAR}DSML${BAR}${name}>`;
}

function closeTag(name: string): string {
  return `<${ZERO_WIDTH}/${BAR}DSML${BAR}${name}>`;
}

function invoke(name: string, parameters: string): string {
  return [
    `<${ZERO_WIDTH}${BAR}DSML${BAR}invoke name="${name}">`,
    parameters,
    closeTag("invoke"),
  ].join("\n");
}

function parameter(name: string, value: string, stringValue = true): string {
  return [
    `<${ZERO_WIDTH}${BAR}DSML${BAR}parameter name="${name}" string="${stringValue}">`,
    value,
    closeTag("parameter"),
  ].join("");
}

function calls(body: string): string {
  return [openTag("calls"), body, closeTag("calls")].join("\n");
}

describe("DSML tool-call compatibility", () => {
  it("parses the zero-width/full-width marker emitted by OpenAI-compatible providers", () => {
    const content = calls(invoke("search_tools", parameter("query", "archive_item")));
    const result = parseDsmlToolCalls(content);

    expect(result.content).toBe("");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]).toMatchObject({
      name: "search_tools",
      arguments: { query: "archive_item" },
    });
    expect(result.toolCalls[0]!.callId).toMatch(/^call_dsml_[a-f0-9]{8}$/);
  });

  it("keeps visible text around a DSML block and strips the markup", () => {
    const content = `Before the call\n${calls(invoke("lookup", parameter("q", "x")))}\nAfter the call`;
    const result = parseDsmlToolCalls(content);

    expect(result.content).toContain("Before the call");
    expect(result.content).toContain("After the call");
    expect(result.content).not.toContain("DSML");
    expect(result.content).not.toContain("invoke");
  });

  it("supports multiple invokes and typed parameter values", () => {
    const body = [
      invoke(
        "first",
        [
          parameter("count", "3", false),
          parameter("enabled", "true", false),
          parameter("payload", '{"a":1}', false),
          parameter("label", "123", true),
        ].join("\n"),
      ),
      invoke("second", parameter("query", "archive_item")),
    ].join("\n");
    const result = parseDsmlToolCalls(calls(body));

    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]!.arguments).toEqual({
      count: 3,
      enabled: true,
      payload: { a: 1 },
      label: "123",
    });
    expect(result.toolCalls[1]!.arguments).toEqual({ query: "archive_item" });
  });

  it("parses ASCII-bar markers too", () => {
    const content = [
      "<|DSML|calls>",
      '<|DSML|invoke name="search_tools">',
      '<|DSML|parameter name="query" string="true">archive_item</|DSML|parameter>',
      "</|DSML|invoke>",
      "</|DSML|calls>",
    ].join("\n");
    const result = parseDsmlToolCalls(content);

    expect(result.content).toBe("");
    expect(result.toolCalls[0]?.arguments).toEqual({ query: "archive_item" });
  });

  it("leaves ordinary assistant text untouched", () => {
    const content = "I can help with that.";
    const result = parseDsmlToolCalls(content);
    expect(result).toEqual({ content, toolCalls: [] });
  });
});

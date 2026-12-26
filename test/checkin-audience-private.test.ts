import { expect, test } from "bun:test";
import { isSensitiveCheckinAudienceInput, redactCheckinAudienceCapabilities } from "../lib/checkin-audience-private.ts";

test("cleanup capability inputs and private receipts are sensitive even with malformed tokens", () => {
  for (const text of ["#确认清理凭据 aabb", "#撤销凭据清理 invalid", "5分钟内发送：#确认清理凭据 secret", "已隔离，撤销：#撤销凭据清理 secret", " ＃ 确认清理凭据 secret", "#确认清理凭据"]) {
    expect(isSensitiveCheckinAudienceInput(text)).toBe(true);
  }
  expect(isSensitiveCheckinAudienceInput("#凭据体检 本人")).toBe(false);
  expect(isSensitiveCheckinAudienceInput("#签到范围")).toBe(false);
});

test("capability redaction covers each command token in input and receipts and preserves other words", () => {
  const source = "5分钟内：#确认清理凭据 abc123 extra\n24小时内：＃ 撤销凭据清理 def456 next";
  expect(redactCheckinAudienceCapabilities(source, "[hidden]")).toBe("5分钟内：#确认清理凭据 [hidden] extra\n24小时内：＃ 撤销凭据清理 [hidden] next");
  expect(redactCheckinAudienceCapabilities("#凭据体检 123 2", "[hidden]")).toBe("#凭据体检 123 2");
  expect(redactCheckinAudienceCapabilities("#确认清理凭据 abc", "$&")).toBe("#确认清理凭据 $&");
});

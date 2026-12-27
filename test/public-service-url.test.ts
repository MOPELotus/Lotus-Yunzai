import { expect, test } from "bun:test";
import { buildPublicServiceUrl, normalizePublicServiceName, normalizePublicServiceUrl } from "../packages/http/public-service-url.ts";

test("custom public UID endpoints bind path, template and query without credentials or fragments", () => {
  const uid = "100123456";
  for (const [raw, expected] of [
    ["https://profiles.example/api/", "https://profiles.example/api/100123456"],
    ["https://profiles.example/api/{UID}/?language=cn", "https://profiles.example/api/100123456/?language=cn"],
    ["http://127.0.0.1:8080/showcase?uid=", "http://127.0.0.1:8080/showcase?uid=100123456"],
  ]) expect(buildPublicServiceUrl(raw, uid)?.href).toBe(expected);
  for (const raw of ["", "file:///tmp/showcase", "javascript:alert(1)", "https://user:password@profiles.example/",
    "https://profiles.example/#fragment", "https://profiles.example/?uid=123", "https://profiles.example/\nuid/", "https://profiles.example/\ud800", "x".repeat(2049)]) {
    expect(buildPublicServiceUrl(raw, uid)).toBeUndefined();
  }
  expect(buildPublicServiceUrl("https://profiles.example/{uid}", "../private")).toBeUndefined();
  expect(normalizePublicServiceUrl(" ")).toBe("");
  expect(normalizePublicServiceUrl(23)).toBeUndefined();
  expect(normalizePublicServiceName(" test\nservice\u0000 ", "fallback")).toBe("test service");
  expect(normalizePublicServiceName("", "fallback")).toBe("fallback");
  expect(normalizePublicServiceName("x".repeat(100))).toHaveLength(60);
  expect(normalizePublicServiceName("😀".repeat(61))).toBe("😀".repeat(60));
});

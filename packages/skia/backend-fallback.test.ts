import { expect, test } from "bun:test";

// Separate processes prevent a previously initialized Vulkan device from masking
// the missing-driver case. This is a CPU compatibility regression, not GPU acceptance.
test.skipIf(process.platform !== "linux")("auto renders without Vulkan; explicit gpu and drawing errors remain strict", async () => {
  const source = `
    import assert from "node:assert/strict";
    import { renderExactPng, renderPng, renderRgba, setImageFooter, setImageRenderPreset,
      ImageSizeLimitError, imageRenderFailureCategory } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const draw = context => { context.fillStyle = "#173653"; context.fillRect(0, 0, 64, 64); };
    setImageRenderPreset("low");
    setImageFooter({ text: "Fixture footer" });
    for (const render of [() => renderExactPng(64, 64, draw),
      () => renderPng(256, 256, draw), () => renderRgba(64, 64, draw)]) {
      const result = await render();
      assert.equal(result.engine.renderer, "CPU");
      assert.ok(result.fallbackReason);
      assert.ok((result.png ?? result.rgba).length > 0);
    }
    await assert.rejects(renderExactPng(64, 64, draw, "gpu"), error => imageRenderFailureCategory(error) === "backend");
    const failure = new Error("fixture business error");
    let calls = 0;
    await assert.rejects(renderExactPng(64, 64, () => { calls++; throw failure; }), error => error === failure);
    assert.equal(calls, 1);
    const controller = new AbortController(); controller.abort(); calls = 0;
    await assert.rejects(renderExactPng(64, 64, () => { calls++; controller.signal.throwIfAborted(); }),
      error => error === controller.signal.reason);
    assert.equal(calls, 1);
    assert.equal(imageRenderFailureCategory(controller.signal.reason), "aborted");
    assert.equal(imageRenderFailureCategory(failure), "drawing");
    assert.equal(imageRenderFailureCategory(new ImageSizeLimitError("fixture")), "size-limit");
    await assert.rejects(renderPng(1000000, 1000000, draw), ImageSizeLimitError);
    console.log("fallback-regression-ok");
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", source], {
    env: { ...process.env, VK_ICD_FILENAMES: "/nonexistent/lotus-vulkan-test.json",
      VK_DRIVER_FILES: "/nonexistent/lotus-vulkan-test.json" },
    stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("fallback-regression-ok");
}, 15_000);

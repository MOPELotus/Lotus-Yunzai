import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const group = process.argv[2];
const files: string[] = [];
const args = ["--no-env-file", "test", "--isolate", "--timeout", "15000"];
const env = { ...process.env };
switch (group) {
  case "unit":
    files.push("test/qqbot-profiles.test.ts", "test/qqbot-profile-links.test.ts",
      "test/qqbot-profile-lifecycle.test.ts", "test/icqq-trss-compatibility.test.ts");
    break;
  case "media":
    if (!Bun.which("ffmpeg")) throw Error("optional-protocol-test:missing-ffmpeg");
    await import("silk-wasm");
    files.push("test/qqbot-media-tools.test.ts");
    args.push("-t", "converts local WAV");
    break;
  case "icqq-sdk": {
    const manifest = await Bun.file(join(root, "adapters/icqq/package.json")).json();
    const sdk = await Bun.file(join(root, "adapters/icqq/node_modules/@icqqjs/icqq/package.json")).json()
      .catch(() => { throw Error("optional-protocol-test:missing-private-icqq-sdk"); });
    if (sdk.name !== "@icqqjs/icqq" || sdk.version !== manifest.dependencies["@icqqjs/icqq"]) {
      throw Error("optional-protocol-test:icqq-sdk-version-mismatch");
    }
    env.ICQQ_OFFLINE_SDK_TEST = "1";
    files.push("test/icqq-native-rich.test.ts", "adapters/icqq/src/native-extension.test.ts");
    break;
  }
  case "gpu":
    env.LOTUS_QQBOT_GPU_TEST = "1";
    files.push("test/qqbot-media-tools.test.ts");
    args.push("-t", "physical GPU");
    break;
  default:
    throw Error("optional-protocol-test:expected-unit-media-icqq-sdk-or-gpu");
}
const child = Bun.spawn([process.execPath, ...args, ...files], { cwd: root, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);

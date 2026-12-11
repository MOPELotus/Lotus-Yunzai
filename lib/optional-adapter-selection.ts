import {createTranslator} from "../packages/i18n/index.ts";
import catalog from "../i18n/zh-CN.json";
const text=createTranslator("core",catalog.messages);
import { createInterface } from "node:readline/promises";
import type { OptionalAdapter } from "./optional-adapter-install.ts";

/** Explicit flags are deterministic; terminal users can choose without knowing any flags. */
export async function chooseOptionalAdapters(options: {
  explicit: readonly OptionalAdapter[]; previous: readonly OptionalAdapter[]; interactive: boolean;
  question?: (prompt:string)=>Promise<string>;
}): Promise<OptionalAdapter[]> {
  if (options.explicit.length) return [...new Set([...options.previous,...options.explicit])];
  if (!options.interactive) return [...options.previous];
  const terminal = options.question ? undefined : createInterface({input:process.stdin,output:process.stderr});
  const question = options.question ?? (prompt=>terminal!.question(prompt));
  try {
    for (;;) {
      const answer = (await question(text("optional-adapter.selection"))).trim().toLowerCase();
      const choices:Record<string,readonly OptionalAdapter[]>={"":[],"0":[],"1":["qqbot"],"qqbot":["qqbot"],"2":["icqq"],"icqq":["icqq"],"3":["qqbot","icqq"],"both":["qqbot","icqq"]};
      if (Object.hasOwn(choices,answer)) return [...new Set([...options.previous,...choices[answer]!])];
    }
  } finally { terminal?.close(); }
}

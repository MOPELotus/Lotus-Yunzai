import type { MessageParameters } from "../../packages/i18n/index.ts";
import { panelText } from "./i18n.ts";
import type chinese from "../i18n/zh-CN.json";

type Key = Extract<keyof typeof chinese.messages, `FileWorkspace.${string}`> extends `FileWorkspace.${infer Name}` ? Name : never;
export function fileText(key: Key, parameters?: MessageParameters) {
  return panelText(`FileWorkspace.${key}`, parameters);
}

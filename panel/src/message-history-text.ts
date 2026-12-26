import { panelText } from "./i18n.ts";
export function messageHistoryText(key: string, parameters?: Record<string, string | number>) {
  return panelText(key.startsWith("message_history.") ? key : `message_history.${key}`, parameters);
}

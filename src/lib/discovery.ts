import type { ConnectionSnapshot } from "../contracts";
import type { TabId } from "./tabs";

/** Discovery lists that are shown in a tab. */
const primitivesByTab: Partial<Record<TabId, string[]>> = {
  tools: ["tools"],
  resources: ["resources", "resourceTemplates"],
  prompts: ["prompts"],
};

export function discoveryErrorTitle(primitive: string) {
  return `Could not list ${primitive === "resourceTemplates" ? "resource templates" : primitive}`;
}

export function discoveryErrorsForTab(connection: ConnectionSnapshot | null, tab: TabId) {
  return (primitivesByTab[tab] ?? []).flatMap((primitive) => {
    const message = connection?.discoveryErrors[primitive];
    return message ? [{ primitive, message }] : [];
  });
}

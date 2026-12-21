import { useEffect } from "react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { NewAgentSetup } from "../components/new-agent/NewAgentSetup";

export function NewAgent() {
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([
      { label: "Agents", translate: true, href: "/agents" },
      { label: "New agent", translate: true },
    ]);
  }, [setBreadcrumbs]);
  return <NewAgentSetup />;
}

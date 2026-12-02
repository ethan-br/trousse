import type { DiscoveryResult } from "../api";
export const defaultAdoptionKeys=(data:DiscoveryResult):Set<string>=>new Set([...data.skills.filter(x=>!x.adopted).map(x=>`skill:${x.harness}:${x.id}`),...data.mcps.filter(x=>!x.adopted).map(x=>`mcp:${x.harness}:${x.id}`)]);

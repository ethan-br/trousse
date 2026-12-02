import type { DiscoveryResult } from "../api";
export const adoptionKey=(kind:string,item:{harness:string;targetId?:string;id:string}):string=>`${kind}:${item.targetId??item.harness}:${item.id}`;
export const defaultAdoptionKeys=(data:DiscoveryResult):Set<string>=>new Set([...data.skills.filter(x=>!x.adopted).map(x=>adoptionKey("skill",x)),...data.mcps.filter(x=>!x.adopted).map(x=>adoptionKey("mcp",x))]);

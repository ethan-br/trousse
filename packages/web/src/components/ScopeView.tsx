import { useMemo,useState } from "react";
import type { AdapterId,ScopeManifest } from "@trousse/core";
import { ADAPTER_IDS,ADAPTER_NAMES,type ScopeId } from "../api";
import { mergeScopeEntry, scopeBadge } from "../lib/scope-resolution";
interface Props {scopeName:string;scopeId:ScopeId;manifest:ScopeManifest;sharedManifest:ScopeManifest;onChange:(manifest:ScopeManifest)=>void;onReset:(id:string)=>void;onEditSkill:(id:string)=>void;onAdd:()=>void}
const names:Record<AdapterId,string>=ADAPTER_NAMES;
export function HarnessBadge({id}:{id:AdapterId}){return <span className={`harness-badge harness-${id}`} title={names[id]} aria-label={names[id]}><svg viewBox="0 0 16 16" aria-hidden="true"><path d={id==="claude-code"?"M8 1 14 4v8l-6 3-6-3V4z":id==="codex"?"M8 1.5 14 12H2z":id==="cursor"?"M2 2h12v12H2z":id==="grok"?"M8 1 14 4v8l-6 3-6-3V4z":id==="opencode"?"M8 1 15 8 8 15 1 8z":"M8 1 10 6l5 2-5 2-2 5-2-5-5-2 5-2z"}/></svg>{names[id]}</span>}
export function ScopeView({scopeName,scopeId,manifest,sharedManifest,onChange,onReset,onEditSkill,onAdd}:Props){
 const [search,setSearch]=useState(""),[filter,setFilter]=useState<AdapterId|"all">("all");
 const local=manifest.skills??{}, shared=sharedManifest.skills??{},items=scopeId==="shared"?local:Object.fromEntries([...new Set([...Object.keys(shared),...Object.keys(local)])].map(id=>[id,mergeScopeEntry((shared as Record<string,Record<string,unknown>>)[id],(local as Record<string,Record<string,unknown>>)[id])]));
 const origin=(id:string)=>scopeBadge(scopeId,id,local,shared);
 const rows=useMemo(()=>Object.entries(items).filter(([id,c])=>{const v=c as {targets?:readonly AdapterId[]};return id.toLowerCase().includes(search.toLowerCase())&&(filter==="all"||v.targets?.includes(filter));}),[items,search,filter]);
 const toggle=(id:string,enabled:boolean)=>onChange({...manifest,skills:{...manifest.skills,[id]:{...manifest.skills?.[id],enabled}}});
 return (
   <section className="workbench">
     <div className="scope-heading">
       <div>
         <h1>{scopeName}</h1>
         <p className="muted">
           {scopeId === "shared" ? "Configure defaults for all machines." : "Shared defaults and overrides for this machine."}
         </p>
       </div>
     </div>
     <div className="workbench-tools">
       <label className="search-box">
         <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
           <circle cx="8.5" cy="8.5" r="4.5" />
           <path d="m12 12 4 4" strokeLinecap="round" />
         </svg>
         <input aria-label="Search skills" placeholder="Search skills…" value={search} onChange={e => setSearch(e.target.value)} />
       </label>
       <button className="secondary-button" onClick={onAdd}>Add skill</button>
     </div>
     <div className="filter-row">
       <span>Show on</span>
       <button className={`filter-chip ${filter === "all" ? "chosen" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
         All harnesses
       </button>
       {ADAPTER_IDS.map(id => (
         <button key={id} className={`filter-chip ${filter === id ? "chosen" : ""}`} aria-pressed={filter === id} onClick={() => setFilter(filter === id ? "all" : id)}>
           {names[id]}
         </button>
       ))}
     </div>
     <div className="asset-list">
       <div className="list-head">
         <span>Name</span><span>Harnesses</span><span>Scope</span><span>Enabled</span>
       </div>
       {rows.map(([id, raw]) => {
         const config = raw as { enabled?: boolean; targets?: readonly AdapterId[] };
         const state = origin(id);
         const enabled = config.enabled !== false;
         const targets = config.targets ?? ADAPTER_IDS;

         return (
           <article className="asset-row" key={id}>
             <button className="asset-main" onClick={() => onEditSkill(id)}>
               <span className="item-icon" aria-hidden="true">✳</span>
               <span className="asset-copy">
                 <strong>{id}</strong>
               </span>
             </button>
             <div className="harness-list">{targets.slice(0, 3).map(target => <HarnessBadge key={target} id={target} />)}</div>
             <span className="asset-scope">
               <span className="inheritance"><i />{state}</span>
               {state === "Machine Override" && <small className="override-indicator">Merged with shared values</small>}
             </span>
             <span className="toggle-cell">
               <button className={`switch ${enabled ? "on" : ""}`} role="switch" aria-checked={enabled} aria-label={`${enabled ? "Disable" : "Enable"} ${id}`} onClick={() => toggle(id, !enabled)}><i /></button>
               <span>{enabled ? "On" : "Off"}</span>
               {scopeId !== "shared" && state === "Machine Override" && (
                 <button className="reset-button" aria-label={`Reset override for ${id}`} onClick={() => onReset(id)}>
                   Reset override
                 </button>
               )}
             </span>
           </article>
         );
       })}
       {rows.length === 0 && <div className="empty-state"><strong>No skills found</strong><p>Try another search or add an item.</p></div>}
     </div>
   </section>
 );
}

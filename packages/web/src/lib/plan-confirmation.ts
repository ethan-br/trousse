export const planConfirmationMatches=(state:{digest:string;machineId:string}|null,digest:string,machineId?:string):boolean=>Boolean(state&&state.digest===digest&&state.machineId===(machineId??""));

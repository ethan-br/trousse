import { isSafeUrl } from "../../../core/src/schema";
export const isSafeOAuthNavigationUrl=(value:string):boolean=>{try{const url=new URL(value);return !url.username&&!url.password&&((url.protocol==="https:")||(url.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(url.hostname.toLowerCase())))&&isSafeUrl(value)}catch{return false}};

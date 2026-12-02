export const formatPairs=(value:Record<string,string>={}):string=>Object.entries(value).map(([key,item])=>`${key}=${item}`).join("\n");
export const parsePairs=(text:string):Record<string,string>=>Object.fromEntries(text.split("\n").map(line=>{const i=line.indexOf("=");return i<1?null:[line.slice(0,i).trim(),line.slice(i+1)];}).filter((item):item is [string,string]=>Boolean(item&&item[0])));

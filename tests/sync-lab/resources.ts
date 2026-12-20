import {openAsBlob} from 'node:fs';
import {join,resolve,sep} from 'node:path';

const local='http://localhost/_capacitor_file_/';
export function localResource(root:string,path:string){
  return local+encodeURIComponent(join(root,path));
}

/** Use the actual staged file: a response synthesized from network bytes would hide bad adapter writes. */
export function localFetch(root:string,resources:string[]=[]):typeof fetch{
  const network=globalThis.fetch;
  return async(input,init)=>{
    const url=String(input);
    if(url.startsWith(local)){
      const path=resolve(decodeURIComponent(url.slice(local.length)));
      if(!path.startsWith(resolve(root)+sep))throw Error('outside fixture');
      resources.push(path);
      return new Response(await openAsBlob(path));
    }
    if(!url.startsWith('http://127.0.0.1:'))throw Error('non-loopback request');
    return network(input,init);
  };
}

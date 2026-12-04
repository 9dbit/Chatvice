import sanitizeHtml from 'sanitize-html';
import {createHash} from 'node:crypto';
import {draftSchema,sourcesSchema} from '../shared/seo-engine';
export function cleanDraft(value:unknown){const d=draftSchema.parse(value);return {...d,content:sanitizeHtml(d.content,{allowedTags:['p','h2','h3','ul','ol','li','strong','em','blockquote','table','thead','tbody','tr','th','td','a','br','code','pre'],allowedAttributes:{a:['href']},allowedSchemes:['https'],allowProtocolRelative:false})};}
export function checks(d:any,s:any[]){const result:any[]=[];if(d.content.replace(/<[^>]+>/g,' ').split(/\s+/).length<150)result.push({code:'length',severity:'error',message:'Draft terlalu pendek. Lengkapi langkah dan contoh yang berguna.'});if(!/<h2[ >]/.test(d.content))result.push({code:'structure',severity:'error',message:'Tambahkan struktur subjudul.'});if(!/href="\/(docs|pricing|features|chatbot-)/.test(d.content))result.push({code:'links',severity:'error',message:'Tambahkan tautan internal yang relevan.'});sourcesSchema.parse(s);return result;}
export function revisionHash(d:any,s:any){return createHash('sha256').update(JSON.stringify({draft:d,sources:s})).digest('hex');}
export function similarity(a:string,b:string){const x=new Set(a.toLowerCase().split(/\W+/)),y=new Set(b.toLowerCase().split(/\W+/));return Array.from(x).filter(v=>y.has(v)).length/Math.max(x.size,y.size,1);}

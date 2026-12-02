import {build} from 'esbuild';
import {mkdir,writeFile} from 'node:fs/promises';
await mkdir('dist/paypal-sandbox',{recursive:true});
await build({entryPoints:['script/paypal-sandbox-ui.tsx'],outfile:'dist/paypal-sandbox/app.js',bundle:true,format:'esm',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},minify:true});
await writeFile('dist/paypal-sandbox/index.html','<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chatvice PayPal Sandbox QA</title><style>body{font:16px system-ui;background:#f5f5fa;color:#171727;margin:0}main{max-width:850px;margin:32px auto;padding:24px}section,form{padding:24px;background:white;border-radius:16px;margin:24px 0}button,a{display:inline-block;margin:8px;padding:12px 18px;border:0;border-radius:24px;background:#253b80;color:white;cursor:pointer}input{display:block;padding:12px;width:90%;margin:12px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}</style></head><body><div id="root"></div><script type="module" src="/qa-assets/app.js"></script></body></html>');
console.log('PAYPAL_SANDBOX_UI_BUILT');

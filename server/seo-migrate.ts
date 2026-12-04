import {pool} from './db';import {SeoStore} from './seo-store';
new SeoStore(pool).initialize().then(()=>console.log('SEO additive migration verified')).catch(()=>{console.error('SEO migration failed');process.exitCode=1;}).finally(()=>pool.end());

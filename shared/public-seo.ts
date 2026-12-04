import {CHATVICE_BRAND} from "./seo-brand";
export const PUBLIC_ORIGIN="https://chatvice.app";
export const PUBLIC_SEO: Record<string, { title: string; description: string }> = {
  "/": {
    title: "Chatvice | AI Customer Service Platform",
    description: "Platform AI customer service terdepan untuk bisnis Indonesia. Otomasi support, live chat, dan eskalasi ke manusia.",
  },
  "/features": {
    title: "Fitur Lengkap | Chatvice",
    description: "Fitur AI chatbot, live chat, knowledge base, eskalasi otomatis, analitik real-time, dan integrasi widget untuk website Anda.",
  },
  "/pricing": {
    title: "Harga & Paket | Chatvice",
    description: "Pilihan paket fleksibel mulai dari gratis. Starter, Pro, dan Enterprise dengan fitur AI customer service lengkap.",
  },
  "/faq": {
    title: "FAQ - Pertanyaan Umum | Chatvice",
    description: "Jawaban untuk pertanyaan umum seputar Chatvice, AI chatbot, integrasi, dan cara kerja platform customer service.",
  },
  "/about": {
    title: "Tentang Kami | Chatvice",
    description: "Kenali tim di balik Chatvice, misi kami untuk merevolusi customer service dengan AI di Indonesia.",
  },
  "/blog": {
    title: "Blog & Artikel | Chatvice",
    description: "Tips, tutorial, dan insight terbaru seputar AI customer service, chatbot, dan strategi bisnis digital.",
  },
  "/docs": {
    title: "Dokumentasi | Chatvice",
    description: "Panduan lengkap integrasi dan penggunaan Chatvice. API docs, widget setup, dan konfigurasi chatbot.",
  },
  "/help": {
    title: "Pusat Bantuan | Chatvice",
    description: "Pusat bantuan Chatvice. Temukan solusi, panduan, dan dukungan untuk mengoptimalkan chatbot Anda.",
  },
  "/contact": {
    title: "Hubungi Kami | Chatvice",
    description: "Hubungi tim Chatvice untuk pertanyaan, partnership, atau dukungan teknis. Kami siap membantu.",
  },
  "/api-docs": {
    title: "API Documentation | Chatvice",
    description: "RESTful API documentation untuk integrasi Chatvice ke aplikasi Anda. Endpoints, authentication, dan contoh kode.",
  },
  "/changelog": {
    title: "Changelog & Update | Chatvice",
    description: "Update terbaru, fitur baru, dan perbaikan di platform Chatvice. Ikuti perkembangan produk kami.",
  },
  "/integrations": {
    title: "Integrasi | Chatvice",
    description: "Integrasikan Chatvice dengan tools favorit Anda. WhatsApp, Telegram, Instagram, dan platform lainnya.",
  },
  "/careers": {
    title: "Karir | Chatvice",
    description: "Bergabung dengan tim Chatvice. Lihat lowongan terbaru dan jadilah bagian dari revolusi AI customer service.",
  },
  "/press": {
    title: "Press & Media | Chatvice",
    description: "Press kit, media resources, dan berita terbaru dari Chatvice untuk jurnalis dan media partner.",
  },
  "/partners": {
    title: "Program Partner | Chatvice",
    description: "Jadilah partner Chatvice. Program reseller, affiliate, dan agency partnership untuk pertumbuhan bersama.",
  },
  "/affiliate": {
    title: "Program Affiliate | Chatvice",
    description: "Dapatkan komisi dengan merekomendasikan Chatvice. Program affiliate dengan komisi kompetitif.",
  },
  "/status": {
    title: "Status Layanan | Chatvice",
    description: "Monitor uptime dan status layanan Chatvice secara real-time. Cek kesehatan sistem kami.",
  },
  "/demo": {
    title: "Demo Widget | Chatvice",
    description: "Coba langsung demo chat widget Chatvice. Lihat bagaimana AI chatbot bekerja untuk bisnis Anda.",
  },
  "/privacy": {
    title: "Kebijakan Privasi | Chatvice",
    description: "Kebijakan privasi Chatvice. Bagaimana kami melindungi data dan privasi pengguna.",
  },
  "/terms": {
    title: "Syarat & Ketentuan | Chatvice",
    description: "Syarat dan ketentuan penggunaan layanan Chatvice. Baca sebelum menggunakan platform kami.",
  },
  "/cookies": {
    title: "Kebijakan Cookie | Chatvice",
    description: "Kebijakan penggunaan cookie di Chatvice. Cara kami menggunakan cookie untuk pengalaman terbaik.",
  },
  "/gdpr": {
    title: "GDPR Compliance | Chatvice",
    description: "Kepatuhan GDPR Chatvice. Bagaimana kami memenuhi standar perlindungan data Eropa.",
  },
  "/security": {
    title: "Keamanan | Chatvice",
    description: "Standar keamanan Chatvice. Enkripsi, proteksi data, dan langkah keamanan platform kami.",
  },
  "/login": {
    title: "Login | Chatvice",
    description: "Masuk ke dashboard Chatvice untuk mengelola chatbot, analitik, dan tim support Anda.",
  },
  "/register": {
    title: "Daftar Gratis | Chatvice",
    description: "Buat akun Chatvice gratis dan mulai otomasi customer service bisnis Anda dengan AI.",
  },
};

PUBLIC_SEO['/']={title:CHATVICE_BRAND.title,description:CHATVICE_BRAND.description};
for(const [path,label]of Object.entries({'/features':'Fitur','/pricing':'Harga & Paket','/docs':'Panduan','/chatbot-toko-online':'AI Customer Service untuk Toko Online','/chatbot-ecommerce':'AI Customer Service untuk E-commerce','/chatbot-company-profile':'AI Assistant untuk Website Perusahaan','/chatbot-customer-service':'AI Customer Service'})){PUBLIC_SEO[path]={title:'Chatvice — '+label,description:CHATVICE_BRAND.description};}
export function cleanPath(value:string){const path=value.split('?')[0];return path==='/'?'/':path.replace(/\/+$/,'');}
export function publicSeo(path:string){return PUBLIC_SEO[cleanPath(path)]||null;}
export function canonicalUrl(path:string){const url=new URL(path,PUBLIC_ORIGIN);const p=cleanPath(url.pathname);const page=url.searchParams.get('page');return PUBLIC_ORIGIN+(p==='/'?'':p)+(p==='/blog'&&page&&/^\d+$/.test(page)&&Number(page)>1?'?page='+Number(page):'');}
export function isUtilityPath(p:string){return /^\/(login|register|admin|merchant|dashboard|chat|widget|widget-demo|auth|pay|reset|forgot|verify|customer|supervisor|embed|select-agent|onboarding|inbox|stores|store|contacts|settings|personal)(?:\/|$)/.test(p);}

PUBLIC_SEO["/compare"]={title:"Chatvice — Perbandingan Solusi Customer Service",description:"Pelajari pilihan fitur customer service sesuai kebutuhan bisnis Anda."};

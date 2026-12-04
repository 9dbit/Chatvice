import { publicSeo, canonicalUrl, PUBLIC_ORIGIN, isUtilityPath } from "@shared/public-seo";
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { SchemaMarkup } from "./seo/schema-markup";

import { websiteSchema, organizationSchema } from "@shared/seo-brand";

interface LandingPageSettings {
  logoUrl?: string;
  faviconUrl?: string;
  ogImageUrl?: string;
  metaTitle?: string;
  metaDescription?: string;
  canonicalUrl?: string;
}



function updateOrCreateMeta(property: string, content: string, isName: boolean = false) {
  const selector = isName ? `meta[name='${property}']` : `meta[property='${property}']`;
  let element = document.querySelector(selector);
  
  if (!element) {
    element = document.createElement('meta');
    if (isName) {
      element.setAttribute('name', property);
    } else {
      element.setAttribute('property', property);
    }
    document.head.appendChild(element);
  }
  
  element.setAttribute('content', content);
}

function updateOrCreateLink(rel: string, href: string, type?: string, sizes?: string) {
  let selector = `link[rel='${rel}']`;
  if (type) selector += `[type='${type}']`;
  if (sizes) selector += `[sizes='${sizes}']`;
  
  let element = document.querySelector(selector);
  
  if (!element) {
    element = document.createElement('link');
    element.setAttribute('rel', rel);
    if (type) element.setAttribute('type', type);
    if (sizes) element.setAttribute('sizes', sizes);
    document.head.appendChild(element);
  }
  
  element.setAttribute('href', href);
}

function getMimeType(url: string): string {
  const ext = url.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ico':
      return 'image/x-icon';
    case 'png':
      return 'image/png';
    case 'svg':
      return 'image/svg+xml';
    case 'gif':
      return 'image/gif';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    default:
      return 'image/png';
  }
}

function updateFavicon(faviconUrl: string) {
  const mimeType = getMimeType(faviconUrl);
  const cacheBuster = `?v=${Date.now()}`;
  const urlWithCache = faviconUrl + cacheBuster;
  
  const existingLinks = document.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
  existingLinks.forEach(link => link.remove());
  
  const link = document.createElement('link');
  link.rel = 'icon';
  link.type = mimeType;
  link.href = urlWithCache;
  document.head.appendChild(link);
  
  const shortcutLink = document.createElement('link');
  shortcutLink.rel = 'shortcut icon';
  shortcutLink.type = mimeType;
  shortcutLink.href = urlWithCache;
  document.head.appendChild(shortcutLink);
  
  const appleTouchLink = document.createElement('link');
  appleTouchLink.rel = 'apple-touch-icon';
  appleTouchLink.href = urlWithCache;
  document.head.appendChild(appleTouchLink);
}

export function DynamicHead() {
  const lastFaviconUrl = useRef<string | null>(null);
  const [location] = useLocation();
  const search=useSearch();
  
  const { data: settings, isError } = useQuery<LandingPageSettings>({
    queryKey: ["/api/landing-settings"],
    staleTime: 60000,
    retry: 2,
  });

  useEffect(() => {
    const pagePath = location === "/" ? "/" : location.replace(/\/$/, "");
    const pageConfig = publicSeo(pagePath);
    const baseUrl = PUBLIC_ORIGIN;
    const currentPath = location === '/' ? '' : location;
    const pageCanonicalUrl = canonicalUrl(pagePath+(search?"?"+search:""));
    const pageSlug = pagePath === "/" ? "home" : pagePath.replace(/^\//, "");
    const ogImageUrl = `${baseUrl}/og/${pageSlug}.png`;
    
    if (pageConfig) {
      document.title = pageConfig.title;
      updateOrCreateMeta('og:title', pageConfig.title);
      updateOrCreateMeta('twitter:title', pageConfig.title, true);
      updateOrCreateMeta('description', pageConfig.description, true);
      updateOrCreateMeta('og:description', pageConfig.description);
      updateOrCreateMeta('twitter:description', pageConfig.description, true);
      updateOrCreateMeta('og:image', ogImageUrl);
      updateOrCreateMeta('og:image:width', '1200');
      updateOrCreateMeta('og:image:height', '630');
      updateOrCreateMeta('twitter:image', ogImageUrl, true);
    }
    updateOrCreateMeta("robots", pageConfig && !isUtilityPath(pagePath) ? "index, follow" : (pagePath.startsWith("/blog/")||pagePath.startsWith("/docs/")) ? (document.querySelector('meta[name="robots"]')?.getAttribute("content") || "index, follow") : "noindex, follow", true);
    
    updateOrCreateLink('canonical', pageCanonicalUrl);
    updateOrCreateMeta('og:url', pageCanonicalUrl);
    updateOrCreateMeta('twitter:url', pageCanonicalUrl, true);
  }, [location, search, settings, isError]);

  useEffect(() => {
    if (isError && !settings) return;
    if (!settings) return;

    if (settings.faviconUrl && settings.faviconUrl !== lastFaviconUrl.current) {
      updateFavicon(settings.faviconUrl);
      lastFaviconUrl.current = settings.faviconUrl;
    }
  }, [settings, isError]);

  return (
    <>
      {location === "/" && <><SchemaMarkup id="org-jsonld" schema={organizationSchema} /><SchemaMarkup id="website-jsonld" schema={websiteSchema} /></>}
    </>
  );
}

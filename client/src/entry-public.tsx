import React from "react";
import { renderToString } from "react-dom/server";
import { Router, Route } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/components/theme-provider";
import { LanguageProvider } from "@/hooks/use-language";
import { TooltipProvider } from "@/components/ui/tooltip";
import { solutionsBySlug } from "@/pages/solutions/solutions-data";
import { competitorsData } from "@/pages/comparison/competitors-data";
import { docArticles } from "@/pages/resources/docs-data";
import { publicSeo, cleanPath } from "@shared/public-seo";
import LandingPage from "@/pages/landing";
import FAQPage from "@/pages/faq";
import FeaturesPage from "@/pages/features";
import PricingPage from "@/pages/pricing-page";
import AboutPage from "@/pages/about";
import APIDocsPage from "@/pages/api-docs";
import ChangelogPage from "@/pages/changelog";
import IntegrationsPage from "@/pages/integrations";
import PrivacyPolicyPage from "@/pages/legal/privacy";
import TermsOfServicePage from "@/pages/legal/terms";
import CookiePolicyPage from "@/pages/legal/cookies";
import GDPRPage from "@/pages/legal/gdpr";
import SecurityPage from "@/pages/legal/security";
import BlogPage from "@/pages/company/blog";
import BlogArticlePage from "@/pages/company/blog-article";
import CareersPage from "@/pages/company/careers";
import PressPage from "@/pages/company/press";
import PartnersPage from "@/pages/company/partners";
import AffiliatePage from "@/pages/company/affiliate";
import ComparisonPage from "@/pages/comparison/comparison-page";
import CompareOverviewPage from "@/pages/comparison/compare-overview";
import SolutionPage from "@/pages/solutions/solution-page";
import MarketingToolsPage from "@/pages/marketing/marketing-tools";
import ContactPage from "@/pages/resources/contact";
import StatusPage from "@/pages/resources/status";
import DocsPage from "@/pages/resources/docs";
import DocArticlePage from "@/pages/resources/doc-article";
import HelpCenterPage from "@/pages/resources/help";
import DemoWidgetPage from "@/pages/seo-demo";
const pages: Record<string, React.ComponentType> = {
  "/": LandingPage,
  "/faq": FAQPage,
  "/features": FeaturesPage,
  "/pricing": PricingPage,
  "/about": AboutPage,
  "/api-docs": APIDocsPage,
  "/changelog": ChangelogPage,
  "/integrations": IntegrationsPage,
  "/privacy": PrivacyPolicyPage,
  "/terms": TermsOfServicePage,
  "/cookies": CookiePolicyPage,
  "/gdpr": GDPRPage,
  "/security": SecurityPage,
  "/blog": BlogPage,
  "/careers": CareersPage,
  "/press": PressPage,
  "/partners": PartnersPage,
  "/affiliate": AffiliatePage,
  "/marketing-tools": MarketingToolsPage,
  "/compare": CompareOverviewPage,
  "/contact": ContactPage,
  "/status": StatusPage,
  "/docs": DocsPage,
  "/help": HelpCenterPage,
  "/demo": DemoWidgetPage,
};

export function describePage(
  path: string,
): { title: string; description: string; lang: string } | null {
  path = cleanPath(path);
  const solution=solutionsBySlug[path.slice(1)];
  const competitor=competitorsData[path.replace("/vs/","")];
  const seo = publicSeo(path) || (solution ? {title:solution.metaTitle,description:solution.metaDescription} : competitor ? {title:"Chatvice vs "+path.split("/").pop(),description:"Bandingkan fitur dan kebutuhan layanan pelanggan."} : null);
  if (
    seo &&
    (pages[path] ||
      solutionsBySlug[path.slice(1)] ||
      competitorsData[path.replace("/vs/", "")])
  )
    return {
      ...seo,
      lang: solutionsBySlug[path.slice(1)] || path === "/" || path === "/demo" ? "id" : "en",
    };
  const doc = docArticles.find((d) => path === "/docs/" + d.slug);
  if (doc)
    return {
      title: doc.title + " | Chatvice Docs",
      description: doc.description,
      lang: "en",
    };
  return null;
}
export function renderPublic(
  path: string,
  queries: { key: unknown[]; data: unknown }[] = [],
) {
  const search = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
  path = cleanPath(path);
  let node: React.ReactNode;
  const Component = pages[path];
  const solution = solutionsBySlug[path.slice(1)];
  const competitor = competitorsData[path.replace("/vs/", "")];
  if (Component) node = <Component />;
  else if (solution) node = <SolutionPage solution={solution} />;
  else if (path.startsWith("/vs/") && competitor)
    node = <ComparisonPage competitor={competitor} />;
  else if (path.startsWith("/blog/"))
    node = (
      <Route path="/blog/:slug">
        <BlogArticlePage />
      </Route>
    );
  else if (path.startsWith("/docs/"))
    node = (
      <Route path="/docs/:slug">
        <DocArticlePage />
      </Route>
    );
  else return null;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: 60000, gcTime: 0 },
    },
  });
  for (const q of queries) queryClient.setQueryData(q.key, q.data);
  try {
    return renderToString(
      <Router ssrPath={path} ssrSearch={search}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider defaultTheme="light">
            <LanguageProvider>
              <TooltipProvider>{node}</TooltipProvider>
            </LanguageProvider>
          </ThemeProvider>
        </QueryClientProvider>
      </Router>,
    );
  } finally {
    queryClient.clear();
  }
}

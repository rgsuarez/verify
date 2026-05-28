/**
 * Framework-aware fix templates. Indexed by `(check_id, stack)`.
 *
 * When verify reports a finding, the briefing layer renders the matching
 * template body inline so the receiving agent gets copy-paste-ready code
 * for the consumer's actual stack — instead of generic prose that has to
 * be translated.
 *
 * Templates are intentionally inline strings (not separate files) for v0.4:
 * fewer moving parts, easier to ship in the npm tarball, easier to grep.
 * If the template count grows past ~30, refactor to file-per-template.
 */

import type { Stack } from "../runner/detect-stack.js";

type FixKey = `${string}:${Stack}`;

const FIXES: Record<FixKey, string> = {
  // canonical-host
  "canonical-host:next-app-router-15": `\`\`\`ts
// app/layout.tsx — declare metadataBase + per-route alternates.canonical
import type { Metadata } from "next";

export const metadata: Metadata = {
  metadataBase: new URL("https://your-prod-host.example.com"),
  alternates: { canonical: "/" },
  // ...your existing metadata fields
};
\`\`\`

In each \`app/<route>/page.tsx\`, override the canonical:

\`\`\`ts
export const metadata: Metadata = {
  title: "About",
  alternates: { canonical: "/about" },
};
\`\`\`

Next.js resolves \`canonical\` against \`metadataBase\`. Verify with
\`view-source:\` after deploy.`,

  "canonical-host:astro-4": `\`\`\`astro
---
// src/layouts/BaseLayout.astro
const canonical = new URL(Astro.url.pathname, Astro.site).href;
---
<head>
  <link rel="canonical" href={canonical} />
</head>
\`\`\`

Make sure \`astro.config.mjs\` declares \`site: "https://your-host.example.com"\`.`,

  // robots-sitemap
  "robots-sitemap:next-app-router-15": `Two files needed.

\`\`\`ts
// app/robots.ts
import type { MetadataRoute } from "next";
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/" }],
    sitemap: "https://your-host.example.com/sitemap.xml",
  };
}
\`\`\`

\`\`\`ts
// app/sitemap.ts
import type { MetadataRoute } from "next";
export default function sitemap(): MetadataRoute.Sitemap {
  const base = "https://your-host.example.com";
  return [
    { url: base,           lastModified: new Date(), changeFrequency: "weekly",  priority: 1.0 },
    { url: \`\${base}/services\`, lastModified: new Date(), changeFrequency: "monthly", priority: 0.9 },
    // ...add the rest of your routes
  ];
}
\`\`\`

Verify after deploy: \`curl -I https://your-host.example.com/robots.txt\` returns
\`HTTP/2 200\` and the body has \`User-agent: *\`.`,

  "robots-sitemap:astro-4": `Two paths.

\`\`\`txt
# public/robots.txt
User-agent: *
Allow: /
Sitemap: https://your-host.example.com/sitemap-index.xml
\`\`\`

Sitemap is provided by \`@astrojs/sitemap\` integration. Add to \`astro.config.mjs\`:

\`\`\`js
import sitemap from "@astrojs/sitemap";
export default defineConfig({
  site: "https://your-host.example.com",
  integrations: [sitemap()],
});
\`\`\`

If you want \`/sitemap.xml\` to serve the index directly (not redirect),
add \`src/pages/sitemap.xml.ts\` returning the sitemap-index XML body —
Astro's \`redirect()\` in static mode emits an HTML meta-refresh, which
Googlebot rejects.`,

  // resource-404
  "resource-404:next-app-router-15": `For static assets in \`public/\`:

1. Confirm the file exists at \`public/<path>\` locally.
2. After build, confirm it's in \`.next/static/\` or copied to your deploy artifact.
3. If using S3 + CloudFront, verify the file uploaded:
   \`aws s3 ls s3://your-bucket/<path>\`. Re-sync if missing.
4. Invalidate CloudFront: \`aws cloudfront create-invalidation --distribution-id <id> --paths "/<path>"\`.`,

  "resource-404:astro-4": `Files in \`public/\` ship to the deploy artifact root.

1. Confirm \`public/<path>\` exists and has expected contents.
2. \`npm run build\` then \`ls dist/<path>\` should show it.
3. Re-deploy. If on S3+CloudFront, sync + invalidate.`,

  // forbidden-text
  "forbidden-text:next-app-router-15": `Search the rendered route(s) for the literal string and remove or replace it.

\`\`\`bash
grep -rn "<forbidden-string>" app/ components/ lib/ public/
\`\`\`

If the string lives in a constants file (e.g., \`lib/constants.ts\`),
update there. If it's in copy/markdown, edit the source file. After fix:

\`\`\`bash
npx verify run --env prod --checks forbidden-text
\`\`\``,

  "forbidden-text:astro-4": `Search content collections + components:

\`\`\`bash
grep -rn "<forbidden-string>" src/
\`\`\`

Edit the source. After deploy:

\`\`\`bash
npx verify run --env prod --checks forbidden-text
\`\`\``,

  // required-text
  "required-text:next-app-router-15": `Add visible text to the failing route. Server components: text directly in JSX
contributes to \`innerText\`. Client components: same. Logo SVG \`alt\` and image
\`alt\` attributes do NOT contribute to \`innerText\` — visible text is required.

For sr-only-but-still-text-content patterns, use a \`.sr-only\` Tailwind utility
\`<span className="sr-only">your-brand-name</span>\` — clipped to 1x1 visually but
included in \`innerText\` per Chromium's renderer.`,

  "required-text:astro-4": `Add visible text to the failing route. Same caveats as Next: \`alt\` attributes
and SVG content don't appear in \`innerText\`. Use a visible span (or
Tailwind \`sr-only\` for accessible-only branding).`,

  // seo-meta
  "seo-meta:next-app-router-15": `\`\`\`ts
// app/<route>/page.tsx
import type { Metadata } from "next";
export const metadata: Metadata = {
  title: "Page Title",
  description: "Search-result-quality description, ~150 chars.",
  openGraph: {
    title: "Page Title",
    description: "Same description, but tuned for social cards.",
    images: ["/og-image.png"],
  },
  alternates: { canonical: "/<route>" },
};
\`\`\``,

  "seo-meta:astro-4": `Set head metadata in your layout or per-page \`<head>\`:

\`\`\`astro
---
const { title, description, ogImage } = Astro.props;
---
<head>
  <title>{title}</title>
  <meta name="description" content={description} />
  <meta property="og:title" content={title} />
  <meta property="og:description" content={description} />
  <meta property="og:image" content={ogImage} />
  <link rel="canonical" href={new URL(Astro.url.pathname, Astro.site).href} />
</head>
\`\`\``,

  // ── React + Vite 6 (SPA) templates ──────────────────────────────────────
  "canonical-host:react-vite-6": `SPAs render client-side; canonical tags must be in the index.html shell
OR injected per-route via react-helmet-async. For a static canonical (single
origin), add to \`index.html\`:

\`\`\`html
<!-- index.html -->
<link rel="canonical" href="https://your-host.example.com" />
\`\`\`

For per-route canonicals in a React Router app, install \`react-helmet-async\`:

\`\`\`tsx
// src/routes/About.tsx
import { Helmet } from 'react-helmet-async';

export function About() {
  return (
    <>
      <Helmet>
        <link rel="canonical" href="https://your-host.example.com/about" />
      </Helmet>
      {/* page content */}
    </>
  );
}
\`\`\`

Wrap the app root once in \`<HelmetProvider>\` (main.tsx).`,

  "seo-meta:react-vite-6": `SPAs need per-route head tags via \`react-helmet-async\`. Install:

\`\`\`bash
npm install react-helmet-async
\`\`\`

Wrap your app root with \`<HelmetProvider>\`, then per route:

\`\`\`tsx
import { Helmet } from 'react-helmet-async';

<Helmet>
  <title>Page Title</title>
  <meta name="description" content="Search-result-quality description, ~150 chars." />
  <meta property="og:title" content="Page Title" />
  <meta property="og:description" content="Social card description." />
  <meta property="og:image" content="/og-image.png" />
  <link rel="canonical" href="https://your-host.example.com/<route>" />
</Helmet>
\`\`\`

For static SSR at build-time, use \`vite-ssg\` instead (renders each route to
HTML so crawlers see metadata without JS).`,

  "robots-sitemap:react-vite-6": `SPAs ship \`public/\` verbatim to the dist. Add:

\`\`\`txt
# public/robots.txt
User-agent: *
Allow: /
Sitemap: https://your-host.example.com/sitemap.xml
\`\`\`

For sitemap.xml in a client-side SPA you have two options:
1. Static hand-written \`public/sitemap.xml\` listing your known routes
2. Generate at build time via \`vite-plugin-sitemap\` — declares routes in
   \`vite.config.ts\`, outputs \`dist/sitemap.xml\` automatically.`,

  "resource-404:react-vite-6": `Assets in \`public/\` ship verbatim to \`dist/\` root. Confirm path:

\`\`\`bash
ls public/<path>           # local
npm run build && ls dist/<path>  # verify it ships
\`\`\`

After deploy, re-sync S3 / CDN origin and invalidate. Common gotcha: case
sensitivity — local macOS filesystems are case-insensitive but S3 is
case-sensitive.`,

  "forbidden-text:react-vite-6": `Search source files AND any config that ships strings to the build:

\`\`\`bash
grep -rn "<forbidden-string>" src/ public/ vite.config.ts
\`\`\`

After fix:

\`\`\`bash
npx verify run --env prod --checks forbidden-text
\`\`\``,

  "required-text:react-vite-6": `Add visible text to the failing route's component. \`alt\` attributes do NOT
contribute to \`innerText\`; neither does SVG inner markup.

For sr-only brand text (invisible but accessible + in innerText), use the
Tailwind \`sr-only\` utility or raw CSS:

\`\`\`tsx
<span className="sr-only">your-brand-name</span>
\`\`\`

If you're not using Tailwind, define the CSS yourself:

\`\`\`css
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
\`\`\``,

  "accessibility:react-vite-6": `axe-core violations on React SPAs commonly stem from:
1. Dynamic content mounted AFTER initial render — axe scans the live DOM,
   so ensure role + aria attributes are set on mount, not lazily.
2. Interactive \`<div onClick>\` missing \`role="button"\` + keyboard handlers.
   Use \`<button>\` unless you have a specific reason not to.
3. Missing form \`<label>\` associations. Prefer wrapping or \`htmlFor\`.
4. Focus trap on modals (use a library: \`@radix-ui/react-dialog\`, \`react-focus-lock\`).

Most common fix set:

\`\`\`tsx
// Wrong: div as button
<div onClick={handleClick}>Save</div>

// Right: real button
<button type="button" onClick={handleClick}>Save</button>

// Wrong: input no label
<input type="email" placeholder="Email" />

// Right: labeled
<label>
  Email
  <input type="email" />
</label>
\`\`\`

Re-run \`verify run --checks accessibility\` after each fix round — violations
are usually clustered on a few component patterns.`,
};

const GENERIC_FALLBACKS: Record<string, string> = {
  "canonical-host":
    'Add a `<link rel="canonical" href="https://your-host/<route>">` element to each page\'s `<head>`. Make sure the host matches your `expectations.canonical_hosts` allowlist exactly.',
  "robots-sitemap":
    "Serve `/robots.txt` (with at minimum `User-agent: *` and `Allow: /` plus a `Sitemap:` declaration) and `/sitemap.xml` (a valid `<urlset>` or `<sitemapindex>`) from your origin. CDN behavior rules can rewrite paths if needed.",
  "resource-404":
    "The flagged URL returned 404. Either restore the asset at the expected path or update the page to reference an existing path.",
  "forbidden-text":
    "Search the project for the flagged string and remove/replace it. Common sources: stale brand names in copy, hardcoded values in constants files, or template literals that didn't get replaced during build.",
  "required-text":
    "Add the required string as visible body text on the affected routes. `alt` attributes and SVG inner text are not extracted by `document.body.innerText`.",
  "seo-meta":
    'Add the missing meta tags to the page\'s `<head>`: `<title>`, `<meta name="description">`, `<link rel="canonical">`, and OpenGraph (`og:title`, `og:description`, `og:image`).',
};

export function resolveFixTemplate(checkId: string, stack: string): string | null {
  const key = `${checkId}:${stack}` as FixKey;
  if (FIXES[key] !== undefined) return FIXES[key];
  return GENERIC_FALLBACKS[checkId] ?? null;
}

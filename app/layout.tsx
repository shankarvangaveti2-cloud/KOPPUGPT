import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ShankarGPT — Think beyond answers",
  description:
    "ShankarGPT is a thoughtful AI workspace powered by NVIDIA, created by Shankar Vangaveti.",
  openGraph: {
    title: "ShankarGPT — Think beyond answers",
    description:
      "A thoughtful AI workspace powered by NVIDIA, created by Shankar Vangaveti.",
    siteName: "ShankarGPT",
    type: "website",
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Fonts via <link> (parallel fetch, preconnect) instead of a
            CSS @import, which serializes behind the main stylesheet
            and delays first paint. Same families/weights as before. */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link
          rel="preconnect"
          href="https://fonts.gstatic.com"
          crossOrigin="anonymous"
        />
        {/* eslint-disable-next-line @next/next/no-page-custom-font -- App Router has no _document; <link> in the root layout is the correct place for stylesheet fonts */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=DM+Sans:wght@400;500;600;700&family=Manrope:wght@400;500;600;700;800&display=swap"
        />
        {/* Apply the saved theme before first paint to avoid a
            dark-mode flash for light-theme users. The page component
            keeps localStorage in sync afterwards. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{if(localStorage.getItem('koppugpt-theme')==='light')" +
              "document.documentElement.dataset.theme='light'}catch(e){}",
          }}
        />
      </head>
      <body>{children}</body>
    </html>
  );
}

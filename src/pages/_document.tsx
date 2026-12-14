import { Html, Head, Main, NextScript } from "next/document";

const THEME_INIT = `
(function() {
  try {
    var apply = function(dark) {
      document.documentElement.classList.toggle('dark', dark);
      var m = document.querySelector('meta[name="theme-color"]');
      if (m) m.setAttribute('content', dark ? '#090c11' : '#eceef1');
    };
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var stored = localStorage.getItem('theme');
    var dark = stored === 'dark' || (stored !== 'light' && mq.matches);
    apply(dark);
    if (mq && typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', function(e) {
        try {
          if (!localStorage.getItem('theme')) {
            apply(e.matches);
          }
        } catch (err) {}
      });
    }
  } catch (e) {}
})();
`;

export default function Document() {
  return (
    <Html lang="en" suppressHydrationWarning>
      <Head>
        <meta name="theme-color" content="#090c11" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content="rationd" />
        <link rel="manifest" href="/manifest.json" />
        <link rel="icon" href="/icon.svg" type="image/svg+xml" />
        <link rel="icon" href="/icon-192.png" sizes="192x192" type="image/png" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180" />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT }} />
      </Head>
      <body className="antialiased">
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}

import "@/styles/globals.css";
import type { AppProps } from "next/app";
import Head from "next/head";
import PageTransition from "@/components/PageTransition";
import ServiceWorkerRegistrar from "@/components/ServiceWorkerRegistrar";

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <Head>
        <title>rationd</title>
        <meta
          name="description"
          content="Track calories and macros. API-first, MCP & AI-ready."
        />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
      </Head>
      <div className="ios-top-blur-fix" aria-hidden="true" />
      <PageTransition>
        <Component {...pageProps} />
      </PageTransition>
      <ServiceWorkerRegistrar />
    </>
  );
}

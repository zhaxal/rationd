import Head from "next/head";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef } from "react";

declare global {
  interface Window {
    Scalar?: {
      createApiReference: (el: HTMLElement, opts: { url: string }) => void;
    };
  }
}

export default function ApiDocsPage() {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let mounted = true;
    const mountScalar = () => {
      if (mounted && containerRef.current && window.Scalar?.createApiReference) {
        containerRef.current.innerHTML = "";
        window.Scalar.createApiReference(containerRef.current, {
          url: "/api/openapi.json",
        });
      }
    };

    if (window.Scalar?.createApiReference) {
      mountScalar();
      return () => {
        mounted = false;
      };
    }

    const script = document.createElement("script");
    script.src = "/api/scalar.js";
    script.async = true;
    script.onload = mountScalar;
    document.body.appendChild(script);

    return () => {
      mounted = false;
    };
  }, []);

  return (
    <>
      <Head>
        <title>API Reference — rationd</title>
      </Head>
      <header
        className="sticky top-0 z-40 border-b px-3 py-2"
        style={{
          borderColor: "var(--line)",
          background: "var(--panel)",
          paddingTop: "calc(0.5rem + env(safe-area-inset-top))",
        }}
      >
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2">
          <Link
            href="/"
            className="btn btn-ghost inline-flex items-center gap-1.5 text-2xs"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            Back to app
          </Link>
          <span className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            rationd // OpenAPI Reference
          </span>
        </div>
      </header>
      <div ref={containerRef} className="min-h-screen bg-bg text-ink" />
    </>
  );
}

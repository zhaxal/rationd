"use client";

import { memo } from "react";
import { Streamdown, type Components } from "streamdown";

const SAFE_URL_RE = /^(https?:\/\/|mailto:)/i;

const markdownComponents: Components = {
  table({ children }) {
    return (
      <div className="my-2 overflow-x-auto rounded border border-line-soft">
        <table className="w-full border-collapse text-left text-xs">{children}</table>
      </div>
    );
  },
  thead({ children }) {
    return (
      <thead className="bg-panel-2 text-2xs uppercase tracking-wider text-ink-dim">
        {children}
      </thead>
    );
  },
  th({ children }) {
    return <th className="border-b border-line px-2.5 py-1.5 font-semibold">{children}</th>;
  },
  td({ children }) {
    return (
      <td className="num border-b border-line-soft px-2.5 py-1.5 align-top text-ink [tr:last-child_&]:border-b-0">
        {children}
      </td>
    );
  },
  ul({ children }) {
    return (
      <ul className="list-disc space-y-1 pl-5 marker:text-ink-faint [&_ol]:mt-1 [&_ul]:mt-1">
        {children}
      </ul>
    );
  },
  ol({ children }) {
    return (
      <ol className="list-decimal space-y-1 pl-5 marker:text-ink-faint [&_ol]:mt-1 [&_ul]:mt-1">
        {children}
      </ol>
    );
  },
  li({ children }) {
    return <li className="leading-relaxed">{children}</li>;
  },
  blockquote({ children }) {
    return (
      <blockquote className="space-y-1 border-l-2 border-accent pl-3 text-ink-dim">
        {children}
      </blockquote>
    );
  },
  h1({ children }) {
    return <h2 className="pt-1 text-sm font-semibold text-ink">{children}</h2>;
  },
  h2({ children }) {
    return <h3 className="pt-1 text-sm font-semibold text-ink">{children}</h3>;
  },
  h3({ children }) {
    return (
      <h4 className="pt-1 text-xs font-semibold uppercase tracking-wider text-ink-dim">
        {children}
      </h4>
    );
  },
  h4({ children }) {
    return (
      <h5 className="pt-1 text-xs font-semibold uppercase tracking-wider text-ink-dim">
        {children}
      </h5>
    );
  },
  h5({ children }) {
    return (
      <h6 className="pt-1 text-xs font-semibold uppercase tracking-wider text-ink-dim">
        {children}
      </h6>
    );
  },
  h6({ children }) {
    return (
      <h6 className="pt-1 text-xs font-semibold uppercase tracking-wider text-ink-dim">
        {children}
      </h6>
    );
  },
  p({ children }) {
    return <p className="leading-relaxed">{children}</p>;
  },
  strong({ children }) {
    return <strong className="font-semibold text-ink">{children}</strong>;
  },
  em({ children }) {
    return <em className="italic">{children}</em>;
  },
  del({ children }) {
    return <del className="text-ink-faint line-through">{children}</del>;
  },
  hr() {
    return <hr className="my-2 border-line-soft" />;
  },
  pre({ children }) {
    return (
      <pre className="my-2 overflow-x-auto rounded border border-line-soft bg-panel-2 px-3 py-2 font-mono text-xs leading-relaxed text-ink">
        {children}
      </pre>
    );
  },
  code({ className, children }) {
    const isBlock = Boolean(className?.startsWith("language-"));
    if (isBlock) {
      return <code className="font-mono text-xs">{children}</code>;
    }
    return (
      <code className="rounded border border-line-soft bg-panel-2 px-1 py-0.5 font-mono text-[0.8125rem] text-ink [pre_&]:border-0 [pre_&]:bg-transparent [pre_&]:p-0 [pre_&]:text-xs">
        {children}
      </code>
    );
  },
  a({ href, children }) {
    if (href && SAFE_URL_RE.test(href)) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="prose-link text-accent underline underline-offset-2"
        >
          {children}
        </a>
      );
    }
    return <span>{children}</span>;
  },
  img({ alt }) {
    return <span>{alt || "image"}</span>;
  },
  input({ type, checked }) {
    if (type === "checkbox") {
      return (
        <input
          type="checkbox"
          checked={Boolean(checked)}
          disabled
          readOnly
          className="mr-1.5 align-middle accent-accent"
        />
      );
    }
    return null;
  },
};

function ChatMarkdownImpl({
  text,
  isAnimating = false,
}: {
  text: string;
  isAnimating?: boolean;
}) {
  return (
    <div className="min-w-0 space-y-2 break-words text-sm leading-relaxed text-ink">
      <Streamdown
        components={markdownComponents}
        controls={false}
        isAnimating={isAnimating}
        mode="streaming"
        linkSafety={{ enabled: false }}
      >
        {text}
      </Streamdown>
    </div>
  );
}

const ChatMarkdown = memo(ChatMarkdownImpl);
export default ChatMarkdown;

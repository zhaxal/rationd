"use client";

import type { ReactNode } from "react";

const INLINE_TOKEN_RE =
  /(`[^`]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|\*[^*\n]+?\*|\[[^\]\n]+\]\([^)\s]+\))/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(INLINE_TOKEN_RE.source, "g");
  let tokenIdx = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${tokenIdx++}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      out.push(
        <code
          key={key}
          className="rounded border border-line-soft bg-panel-2 px-1 py-0.5 font-mono text-[0.8125rem] text-ink"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      out.push(
        <strong key={key} className="font-semibold text-ink">
          {renderInline(token.slice(2, -2), key)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      out.push(
        <em key={key} className="italic">
          {renderInline(token.slice(1, -1), key)}
        </em>,
      );
    } else if (token.startsWith("[")) {
      const m = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(token);
      if (m && /^https?:\/\//i.test(m[2])) {
        out.push(
          <a
            key={key}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent underline underline-offset-2"
          >
            {m[1]}
          </a>,
        );
      } else {
        out.push(token);
      }
    } else {
      out.push(token);
    }

    lastIndex = re.lastIndex;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

export default function ChatMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre
          key={`b-${blockIdx++}`}
          className="overflow-x-auto rounded border border-line-soft bg-panel-2 px-3 py-2 font-mono text-xs leading-relaxed text-ink"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockIdx++}`} className="border-line-soft" />);
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2], `h-${blockIdx}`);
      if (level <= 2) {
        blocks.push(
          <h3 key={`b-${blockIdx++}`} className="pt-1 text-sm font-semibold text-ink">
            {content}
          </h3>,
        );
      } else {
        blocks.push(
          <h4
            key={`b-${blockIdx++}`}
            className="pt-1 text-xs font-semibold uppercase tracking-wider text-ink-dim"
          >
            {content}
          </h4>,
        );
      }
      i += 1;
      continue;
    }

    // Unordered list
    if (/^([-*•])\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^([-*•])\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^([-*•])\s+/, ""));
        i += 1;
      }
      const key = `ul-${blockIdx++}`;
      blocks.push(
        <ul key={key} className="list-disc space-y-1 pl-4 marker:text-ink-faint">
          {items.map((item, idx) => (
            <li key={`${key}-${idx}`}>{renderInline(item, `${key}-${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      const key = `ol-${blockIdx++}`;
      blocks.push(
        <ol key={key} className="list-decimal space-y-1 pl-4 marker:text-ink-faint">
          {items.map((item, idx) => (
            <li key={`${key}-${idx}`}>{renderInline(item, `${key}-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (consecutive non-special lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (
        !cur ||
        cur.startsWith("```") ||
        /^(-{3,}|\*{3,})$/.test(cur) ||
        /^(#{1,3})\s+/.test(cur) ||
        /^([-*•])\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(lines[i].trim());
      i += 1;
    }
    const pKey = `p-${blockIdx++}`;
    blocks.push(
      <p key={pKey} className="leading-relaxed">
        {paraLines.map((pLine, idx) => (
          <span key={`${pKey}-${idx}`}>
            {idx > 0 && <br />}
            {renderInline(pLine, `${pKey}-${idx}`)}
          </span>
        ))}
      </p>,
    );
  }

  return <div className="space-y-2 text-sm leading-relaxed text-ink">{blocks}</div>;
}
